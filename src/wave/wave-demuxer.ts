/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { InvalidRecordingError } from '../misc';
import { AudioCodec } from '../codec';
import { Demuxer } from '../demuxer';
import { Input } from '../input';
import { InputAudioTrackBacking } from '../input-track';
import { PacketRetrievalOptions } from '../media-sink';
import { DEFAULT_TRACK_DISPOSITION, MetadataTags } from '../metadata';
import {
	assert,
	binarySearchLessOrEqual,
	createUtcDate,
	floorToMultiple,
	isThenable,
	parseIsoSuffix,
	roundIfAlmostInteger,
	strictTextDecoder,
	UNDETERMINED_LANGUAGE,
} from '../misc';
import { EncodedPacket, PLACEHOLDER_DATA } from '../packet';
import { readAscii, readBytes, Reader, readU16, readU32, readU64 } from '../reader';
import { ID3_V2_HEADER_SIZE, parseId3V2Tag, readId3V2Header } from '../id3';

export enum WaveFormat {
	PCM = 0x0001,
	IEEE_FLOAT = 0x0003,
	ALAW = 0x0006,
	MULAW = 0x0007,
	EXTENSIBLE = 0xFFFE,
}

type WaveDataChunk = { start: number; offset: number; size: number; open: boolean };

export class WaveDemuxer extends Demuxer {
	reader: Reader;

	metadataPromise: Promise<void> | null = null;
	private dataChunks: WaveDataChunk[] = [];
	private headers = this.readChunks();
	private advancing: Promise<void> | null = null;
	headersDone = false;
	audioInfo: {
		format: number;
		numberOfChannels: number;
		sampleRate: number;
		sampleSizeInBytes: number;
		blockSizeInBytes: number;
	} | null = null;

	trackBackings: WaveAudioTrackBacking[] = [];
	metadataTags: MetadataTags = {};

	constructor(input: Input) {
		super(input);

		this.reader = input._reader;
	}

	async readMetadata() {
		return this.metadataPromise ??= (async () => {
			do {
				await this.advanceChunks();
			} while (!this.headersDone && (this.reader.fileSize !== null || !this.audioInfo));
			if (!this.audioInfo || !this.dataChunks.length) {
				throw new InvalidRecordingError('Invalid WAVE file - missing "fmt " or "data" chunk');
			}
			this.trackBackings.push(new WaveAudioTrackBacking(this));
		})();
	}

	private advanceChunks() {
		return this.advancing ??= this.headers.next().then(({ done }) => {
			if (done) this.headersDone = true;
		}).finally(() => { this.advancing = null; });
	}

	private async* readChunks() {
		let slice = this.reader.requestSlice(0, 12);
		if (isThenable(slice)) slice = await slice;
		assert(slice);

		const riffType = readAscii(slice, 4);
		const littleEndian = riffType !== 'RIFX';

		const isRf64 = riffType === 'RF64';

		const outerChunkSize = readU32(slice, littleEndian);

		// Streaming writers use zero or all ones for a RIFF size they cannot backpatch.
		let sizesUnfinalized = !isRf64 && (outerChunkSize === 0 || outerChunkSize === 0xffffffff);

		let totalFileSize = isRf64 || sizesUnfinalized
			? this.reader.fileSize
			: outerChunkSize + 8;
		const format = readAscii(slice, 4);

		if (format !== 'WAVE') {
			throw new InvalidRecordingError('Invalid WAVE file - wrong format');
		}

		let chunksRead = 0;
		let rf64DataSize: number | null = null;
		let currentPos = slice.filePos;
		const skipTags = this.input._formatOptions.wave?.skipMetadataTags;

		while (totalFileSize === null || currentPos < totalFileSize) {
			let slice = this.reader.requestSlice(currentPos, 8);
			if (isThenable(slice)) slice = await slice;
			if (!slice) {
				// A short read can establish EOF after the streaming RIFF header was read.
				if (this.input._formatOptions.wave?.requireCompleteData
					&& (totalFileSize !== null || currentPos < (this.reader.fileSize ?? 0))) {
					throw new InvalidRecordingError('Incomplete WAVE chunk header.');
				}
				break;
			}

			const chunkId = readAscii(slice, 4);
			let chunkSize = readU32(slice, littleEndian);
			const startPos = slice.filePos;

			if (isRf64 && chunksRead === 0 && chunkId !== 'ds64') {
				throw new InvalidRecordingError('Invalid RF64 file: First chunk must be "ds64".');
			}

			if (chunkId === 'fmt ') {
				if (this.audioInfo && this.input._formatOptions.wave?.requireCompleteData) {
					throw new InvalidRecordingError('Unsupported WAVE sample layout.');
				}
				await this.parseFmtChunk(startPos, chunkSize, littleEndian);
				// The frame width was unknown while reading any data chunks preceding fmt.
				if (this.input._formatOptions.wave?.requireCompleteData) {
					for (const chunk of this.dataChunks) this.capDataSize(chunk, totalFileSize);
				}
			} else if (chunkId === 'data') {
				chunkSize = rf64DataSize ?? chunkSize;
				rf64DataSize = null;
				const open = (sizesUnfinalized && chunkSize === 0)
					|| (!isRf64 && chunkSize === 0xffffffff) || chunkSize === Number.MAX_SAFE_INTEGER;
				const chunk = {
					start: startPos, offset: this.dataSize, size: open ? Number.MAX_SAFE_INTEGER : chunkSize, open,
				};
				this.capDataSize(chunk, totalFileSize);
				this.dataChunks.push(chunk);
				this.headersDone = open || startPos + chunkSize + (chunkSize & 1) >= (totalFileSize ?? Infinity);
				yield;
				if (this.headersDone) return;
			} else if (chunkId === 'ds64') {
				// File and data chunk sizes are defined in here instead

				let ds64Slice = this.reader.requestSlice(startPos, chunkSize);
				if (isThenable(ds64Slice)) ds64Slice = await ds64Slice;
				if (!ds64Slice) break;

				if (chunkSize < 16) {
					throw new InvalidRecordingError('Invalid RF64 file: "ds64" chunk is too small.');
				}

				// Sizes past what a JS number can address exactly can't be real, they're just placeholders. We need
				// to cap here to make sure the downstream math still works correctly
				const riffChunkSize = Math.min(readU64(ds64Slice, littleEndian), Number.MAX_SAFE_INTEGER);
				rf64DataSize = Math.min(readU64(ds64Slice, littleEndian), Number.MAX_SAFE_INTEGER);

				sizesUnfinalized = riffChunkSize === 0;
				totalFileSize = sizesUnfinalized
					? this.reader.fileSize
					: riffChunkSize + 8;
			} else if (!skipTags && chunkId === 'LIST') {
				await this.parseListChunk(startPos, chunkSize, littleEndian);
			} else if (!skipTags && (chunkId === 'ID3 ' || chunkId === 'id3 ')) {
				await this.parseId3Chunk(startPos, chunkSize);
			}

			currentPos = startPos + chunkSize + (chunkSize & 1); // Handle padding
			chunksRead++;
		}
	}

	private async parseFmtChunk(startPos: number, size: number, littleEndian: boolean) {
		let slice = this.reader.requestSlice(startPos, size);
		if (isThenable(slice)) slice = await slice;
		if (!slice) return; // File too short

		if (size < 14) {
			throw new InvalidRecordingError('Invalid WAVE file - "fmt " chunk is too small');
		}

		let formatTag = readU16(slice, littleEndian);
		const numChannels = readU16(slice, littleEndian);
		const sampleRate = readU32(slice, littleEndian);
		slice.skip(4); // Bytes per second
		const blockAlign = readU16(slice, littleEndian);
		const strict = this.input._formatOptions.wave?.requireCompleteData;

		if (numChannels === 0 || sampleRate === 0) {
			throw new InvalidRecordingError('Invalid WAVE file - channel count and sample rate must be positive');
		}

		let bitsPerSample: number;

		if (size < 16) { // Plain WAVEFORMAT
			bitsPerSample = 8;
		} else {
			bitsPerSample = readU16(slice, littleEndian);
		}

		// Handle WAVEFORMATEXTENSIBLE
		if (size >= 18 && formatTag !== 0x0165) {
			const cbSize = readU16(slice, littleEndian);
			const remainingSize = size - 18;
			const extensionSize = Math.min(remainingSize, cbSize);

			if (extensionSize >= 22 && formatTag === WaveFormat.EXTENSIBLE) {
				// Parse WAVEFORMATEXTENSIBLE
				const precision = readU16(slice, littleEndian);
				slice.skip(4); // Channel mask
				const subFormat = readBytes(slice, 16);

				// Get actual format from subFormat GUID
				formatTag = subFormat[0]! | (subFormat[1]! << 8);
				if (strict && (!precision || precision > bitsPerSample
					|| (formatTag === WaveFormat.IEEE_FLOAT && precision !== bitsPerSample)
					|| ![0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113].every((v, i) => subFormat[i + 2] === v))) {
					throw new InvalidRecordingError('Unsupported WAVE sample layout.');
				}
			}
		}

		if (formatTag === WaveFormat.MULAW || formatTag === WaveFormat.ALAW) {
			bitsPerSample = 8;
		}

		if (
			formatTag !== WaveFormat.PCM
			&& formatTag !== WaveFormat.IEEE_FLOAT
			&& formatTag !== WaveFormat.ALAW
			&& formatTag !== WaveFormat.MULAW
		) {
			throw new InvalidRecordingError(
				`Unsupported WAVE codec (format tag ${formatTag}). Only integer/float PCM, A-law, and μ-law are`
				+ ` supported.`,
			);
		}
		if (formatTag === WaveFormat.PCM && ![8, 16, 24, 32].includes(bitsPerSample)) {
			throw new InvalidRecordingError(
				`Unsupported WAVE PCM bit depth (${bitsPerSample}). Only 8, 16, 24, and 32 bits are supported.`,
			);
		}
		if (formatTag === WaveFormat.IEEE_FLOAT && ![32, 64].includes(bitsPerSample)) {
			throw new InvalidRecordingError(
				`Unsupported WAVE float bit depth (${bitsPerSample}). Only 32 and 64 bits are supported.`,
			);
		}

		const sampleSizeInBytes = Math.ceil(bitsPerSample / 8);
		if (strict && blockAlign !== numChannels * sampleSizeInBytes) {
			throw new InvalidRecordingError('Unsupported WAVE sample layout.');
		}
		this.audioInfo = {
			format: formatTag,
			numberOfChannels: numChannels,
			sampleRate,
			sampleSizeInBytes,
			blockSizeInBytes: numChannels * sampleSizeInBytes,
		};
	}

	private async parseListChunk(startPos: number, size: number, littleEndian: boolean) {
		if (size < 4) return; // Chunk too short

		let slice = this.reader.requestSlice(startPos, size);
		if (isThenable(slice)) slice = await slice;
		if (!slice) return; // File too short

		const infoType = readAscii(slice, 4);
		if (infoType !== 'INFO' && infoType !== 'INF0') { // exiftool.org claims INF0 can happen
			return; // Not an INFO chunk
		}

		let currentPos = slice.filePos;
		while (currentPos <= startPos + size - 8) {
			slice.filePos = currentPos;

			const chunkName = readAscii(slice, 4);
			const chunkSize = readU32(slice, littleEndian);
			if (chunkSize > slice.remainingLength) {
				break; // The sub-chunk doesn't fit into the LIST chunk
			}

			const bytes = readBytes(slice, chunkSize);
			const nullIndex = bytes.indexOf(0);
			const stringBytes = bytes.subarray(0, nullIndex === -1 ? bytes.length : nullIndex);

			// The spec says Latin-1, but many writers (like FFmpeg) put UTF-8 in here. Latin-1 text with non-ASCII
			// characters is virtually never valid UTF-8, so try that first.
			let value: string;
			try {
				value = strictTextDecoder.decode(stringBytes);
			} catch {
				value = '';
				for (const byte of stringBytes) {
					value += String.fromCharCode(byte);
				}
			}

			this.metadataTags.raw ??= {};
			this.metadataTags.raw[chunkName] = value;

			switch (chunkName) {
				case 'INAM':
				case 'TITL': {
					this.metadataTags.title ??= value;
				}; break;

				case 'TIT3': {
					this.metadataTags.description ??= value;
				}; break;

				case 'IART': {
					this.metadataTags.artist ??= value;
				}; break;

				case 'IPRD': {
					this.metadataTags.album ??= value;
				}; break;

				case 'IPRT':
				case 'ITRK':
				case 'TRCK': {
					const parts = value.split('/');
					const trackNum = Number.parseInt(parts[0]!, 10);
					const tracksTotal = parts[1] && Number.parseInt(parts[1], 10);

					if (Number.isInteger(trackNum) && trackNum > 0) {
						this.metadataTags.trackNumber ??= trackNum;
					}
					if (tracksTotal && Number.isInteger(tracksTotal) && tracksTotal > 0) {
						this.metadataTags.tracksTotal ??= tracksTotal;
					}
				}; break;

				case 'ICRD': {
					const date = parseIsoSuffix(value);
					if (date) {
						this.metadataTags.date ??= date;
					}
				}; break;

				case 'YEAR': {
					const year = Number.parseInt(value, 10);
					const date = createUtcDate(year);
					if (year > 0 && !Number.isNaN(date.getTime())) {
						this.metadataTags.date ??= date;
					}
				}; break;

				case 'IGNR':
				case 'GENR': {
					this.metadataTags.genre ??= value;
				}; break;

				case 'ICMT':
				case 'CMNT':
				case 'COMM': {
					this.metadataTags.comment ??= value;
				}; break;
			}

			currentPos += 8 + chunkSize + (chunkSize & 1); // Handle padding
		}
	}

	private async parseId3Chunk(startPos: number, size: number) {
		// Parse ID3 tag embedded in WAV file (non-default, but used a lot in practice anyway)
		if (size < ID3_V2_HEADER_SIZE) return; // Chunk too short

		let slice = this.reader.requestSlice(startPos, size);
		if (isThenable(slice)) slice = await slice;
		if (!slice) return; // File too short

		const id3V2Header = readId3V2Header(slice);
		if (id3V2Header) {
			// Clamp to the available data in case the ID3 header claims more than the WAV chunk provides
			// https://github.com/Vanilagy/mediabunny/issues/300
			const availableSize = size - ID3_V2_HEADER_SIZE;
			id3V2Header.size = Math.min(id3V2Header.size, availableSize);

			if (id3V2Header.size > 0) {
				const contentSlice = slice.slice(startPos + ID3_V2_HEADER_SIZE, id3V2Header.size);
				parseId3V2Tag(contentSlice, id3V2Header, this.metadataTags);
			}
		}
	}

	getCodec(): AudioCodec | null {
		assert(this.audioInfo);

		if (this.audioInfo.format === WaveFormat.MULAW) {
			return 'ulaw';
		}
		if (this.audioInfo.format === WaveFormat.ALAW) {
			return 'alaw';
		}

		// All formats are little-endian, even in RIFX!

		if (this.audioInfo.format === WaveFormat.PCM) {
			if (this.audioInfo.sampleSizeInBytes === 1) {
				return 'pcm-u8';
			} else if (this.audioInfo.sampleSizeInBytes === 2) {
				return 'pcm-s16';
			} else if (this.audioInfo.sampleSizeInBytes === 3) {
				return 'pcm-s24';
			} else if (this.audioInfo.sampleSizeInBytes === 4) {
				return 'pcm-s32';
			}
		}
		if (this.audioInfo.format === WaveFormat.IEEE_FLOAT) {
			if (this.audioInfo.sampleSizeInBytes === 4) {
				return 'pcm-f32';
			} else if (this.audioInfo.sampleSizeInBytes === 8) {
				return 'pcm-f64';
			}
		}

		assert(false);
	}

	private capDataSize(chunk: WaveDataChunk, fileEnd = this.reader.fileSize) {
		const end = Math.min(fileEnd ?? Infinity, this.reader.fileSize ?? Infinity);
		const remaining = Math.min(chunk.size, Math.max(0, end - chunk.start));
		const size = this.audioInfo ? floorToMultiple(remaining, this.audioInfo.blockSizeInBytes) : remaining;
		const incomplete = chunk.open ? Number.isFinite(end) && size < remaining : size < chunk.size;
		if (incomplete && this.input._formatOptions.wave?.requireCompleteData) {
			throw new InvalidRecordingError('Incomplete WAVE data chunk.');
		}
		chunk.size = size;
	}

	get dataSize() {
		const last = this.dataChunks.at(-1);
		if (!last) return 0;
		this.capDataSize(last);
		return last.offset + last.size;
	}

	get sizeKnown() {
		return this.headersDone && (!this.dataChunks.at(-1)?.open || this.reader.fileSize !== null);
	}

	async chunkAt(offset: number, clamp: boolean) {
		while (offset >= this.dataSize && !this.headersDone) await this.advanceChunks();
		const end = this.dataSize;
		if (offset < 0 || !end || (!clamp && offset >= end)) return;
		const index = binarySearchLessOrEqual(this.dataChunks, Math.min(offset, end - 1), chunk => chunk.offset);
		return this.dataChunks[index];
	}

	async getMimeType() {
		return 'audio/wav';
	}

	async getTrackBackings() {
		await this.readMetadata();
		return this.trackBackings;
	}

	async getMetadataTags() {
		await this.readMetadata();
		return this.metadataTags;
	}
}

const PACKET_SIZE_IN_FRAMES = 2048;

class WaveAudioTrackBacking implements InputAudioTrackBacking {
	constructor(public demuxer: WaveDemuxer) {}

	getType() {
		return 'audio' as const;
	}

	getNumber() {
		return 1;
	}

	getCodec() {
		return this.demuxer.getCodec();
	}

	getInternalCodecId() {
		assert(this.demuxer.audioInfo);
		return this.demuxer.audioInfo.format;
	}

	async getDecoderConfig(): Promise<AudioDecoderConfig | null> {
		const codec = this.demuxer.getCodec();
		if (!codec) {
			return null;
		}

		assert(this.demuxer.audioInfo);
		return {
			codec,
			numberOfChannels: this.demuxer.audioInfo.numberOfChannels,
			sampleRate: this.demuxer.audioInfo.sampleRate,
		};
	}

	getNumberOfChannels() {
		assert(this.demuxer.audioInfo);
		return this.demuxer.audioInfo.numberOfChannels;
	}

	getSampleRate() {
		assert(this.demuxer.audioInfo);
		return this.demuxer.audioInfo.sampleRate;
	}

	getTimeResolution() {
		assert(this.demuxer.audioInfo);
		return this.demuxer.audioInfo.sampleRate;
	}

	isRelativeToUnixEpoch() {
		return false;
	}

	getUnixTimeForTimestamp() {
		return null;
	}

	getPairingMask() {
		return 1n;
	}

	getBitrate() {
		return null;
	}

	getAverageBitrate() {
		return null;
	}

	async getDurationFromMetadata() {
		if (!this.demuxer.sizeKnown) return null;
		return this.demuxer.dataSize / this.demuxer.audioInfo!.blockSizeInBytes / this.demuxer.audioInfo!.sampleRate;
	}

	async getLiveRefreshInterval() {
		return null;
	}

	getName() {
		return null;
	}

	getLanguageCode() {
		return UNDETERMINED_LANGUAGE;
	}

	getDisposition() {
		return {
			...DEFAULT_TRACK_DISPOSITION,
		};
	}

	private async packetAtFrame(
		frame: number,
		options: PacketRetrievalOptions,
		clamp = false,
	): Promise<EncodedPacket | null> {
		const { audioInfo, reader } = this.demuxer;
		assert(audioInfo);
		const block = audioInfo.blockSizeInBytes;
		const chunk = await this.demuxer.chunkAt(frame * block, clamp);
		if (!chunk) return null;

		// Packets end at a data chunk boundary. Metadata and RIFF padding never enter the sample timeline.
		const within = Math.min(frame * block - chunk.offset, chunk.size - 1);
		const offset = floorToMultiple(within, PACKET_SIZE_IN_FRAMES * block);
		const length = Math.min(PACKET_SIZE_IN_FRAMES * block, chunk.size - offset);
		let data: Uint8Array = PLACEHOLDER_DATA;
		if (!options.metadataOnly || reader.fileSize === null) {
			let slice = reader.requestSlice(chunk.start + offset, length);
			if (isThenable(slice)) slice = await slice;
			if (!slice) {
				// A failed read on an unsized source reveals its physical end.
				assert(reader.fileSize !== null);
				return this.packetAtFrame(frame, options, clamp);
			}
			if (!options.metadataOnly) data = readBytes(slice, length);
		}
		const startFrame = (chunk.offset + offset) / block;
		return new EncodedPacket(data, 'key', startFrame / audioInfo.sampleRate,
			length / block / audioInfo.sampleRate, startFrame, length);
	}

	getFirstPacket(options: PacketRetrievalOptions) {
		return this.packetAtFrame(0, options);
	}

	getPacket(timestamp: number, options: PacketRetrievalOptions) {
		assert(this.demuxer.audioInfo);
		return this.packetAtFrame(
			Math.floor(roundIfAlmostInteger(timestamp * this.demuxer.audioInfo.sampleRate)), options, true,
		);
	}

	getNextPacket(packet: EncodedPacket, options: PacketRetrievalOptions) {
		assert(this.demuxer.audioInfo);
		const next = packet.sequenceNumber + packet.byteLength / this.demuxer.audioInfo.blockSizeInBytes;
		return this.packetAtFrame(next, options);
	}

	getKeyPacket(timestamp: number, options: PacketRetrievalOptions) {
		return this.getPacket(timestamp, options);
	}

	getNextKeyPacket(packet: EncodedPacket, options: PacketRetrievalOptions) {
		return this.getNextPacket(packet, options);
	}
}
