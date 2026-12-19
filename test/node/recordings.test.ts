import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
	ALL_FORMATS,
	AudioSampleSink,
	BufferSource,
	BufferTarget,
	Conversion,
	EncodedPacketSink,
	Input,
	MP4,
	Output,
	ReadableStreamSource,
	UrlSource,
	WEBM,
	WebMOutputFormat,
} from '../../src/index.js';

// These short recordings come from the Casai reproductions. No browser or external codecs are needed here.
const recording = (name: string) => {
	return new Uint8Array(readFileSync(new URL('../public/recordings/' + name, import.meta.url)));
};
const open = (name: string) => new Input({ formats: ALL_FORMATS, source: new BufferSource(recording(name)) });
const packets = async (input: Input) => new EncodedPacketSink((await input.getPrimaryAudioTrack())!);

test('Live WebM delivers the first Opus packet while the recording is still open', async () => {
	using reference = open('live.webm');
	const first = await (await packets(reference)).getFirstPacket();
	expect(first).not.toBeNull();

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(recording('live.webm').subarray(0, 8192));
		},
	});
	using live = new Input({ formats: [WEBM], source: new ReadableStreamSource(stream) });
	const early = await (await packets(live)).getFirstPacket();
	expect(early?.data).toEqual(first!.data);
	expect(early?.timestamp).toBe(first!.timestamp);
});

test.each([['two-notes.mka', 0.35], ['no-gap.mka', 0.25]] as const)(
	'%s keeps the same PCM timeline when reading sequentially and seeking',
	async (name, second) => {
		using input = open(name);
		const sink = new AudioSampleSink((await input.getPrimaryAudioTrack())!);
		const times = [];
		for await (const sample of sink.samples()) {
			times.push(sample.timestamp);
			sample.close();
		}
		expect(times).toEqual([0, second]);
		const sought = await sink.getSample(0.4);
		expect(sought?.timestamp).toBe(second);
		sought?.close();
	},
);

test.each([['delay.webm', 50, undefined], ['padding.webm', 51, 13500000]] as const)(
	'%s preserves the exact delay, end padding and every Opus packet',
	async (name, count, padding) => {
		using input = open(name);
		const target = new BufferTarget();
		const output = new Output({ format: new WebMOutputFormat(), target });
		const copy = await Conversion.init({ input, output, copy: { mode: 'forced' } });
		await copy.execute();
		using result = new Input({ source: new BufferSource(target.buffer!), formats: [WEBM] });
		const original = await packets(input);
		const copied = await packets(result);
		const first = await copied.getFirstPacket();
		expect(first?.timestamp).toBe(-0.007); // One millisecond ticks
		expect(first?.sideData.audioCodecDelay).toBe(0.0065);
		const before = [];
		for await (const packet of original.packets()) {
			before.push(packet.data);
		}
		let i = 0;
		for await (const packet of copied.packets()) {
			expect(packet.data).toEqual(before[i++]);
			expect(packet.sideData.audioDiscardPaddingNs).toBe(i === count ? padding : undefined);
		}
		expect(i).toBe(count);
		expect(i).toBe(before.length);
	},
);

test('HTTP 200 with Content-Length can discover the first MP4 track before EOF', async () => {
	const bytes = recording('chrome.mp4');
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes.subarray(0, 4096));
		},
	});
	const source = new UrlSource('https://example.invalid/recording.mp4', {
		maxCacheSize: 8192,
		fetchFn: async () => new Response(stream, { headers: { 'Content-Length': String(bytes.length) } }),
	});
	using input = new Input({ formats: [MP4], source });
	expect(await input.getPrimaryAudioTrack()).not.toBeNull();
});

test('MP4 fragment reads can start after a header larger than the stream cache', async () => {
	const bytes = recording('with-cover.mp4');
	let offset = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= bytes.length) {
				controller.close();
				return;
			}
			controller.enqueue(bytes.subarray(offset, offset + 16384));
			offset += 16384;
		},
	});
	const source = new ReadableStreamSource(stream, { maxCacheSize: 65536 });
	using input = new Input({ formats: [MP4], source });
	expect((await (await packets(input)).getFirstPacket())?.data.length).toBe(342);
});

test.each(['tone.ogg', 'tone.mp3'])('%s ends at exactly one second', async (name) => {
	using input = open(name);
	const track = (await input.getPrimaryAudioTrack())!;
	// MP3 keeps the coded packet duration. The decoder must honor the separate playable endpoint.
	expect(await track.computeDuration()).toBe(name === 'tone.mp3' ? 44975 / 44100 : 1);
	const last = await new EncodedPacketSink(track).getPacket(Infinity);
	expect(last?.sideData.audioEndTimestamp).toBe(1);
	expect(last?.sideData.audioEndTrimmed).toBe(true);
});

test('Appending more audio invalidates the original MP3 frame count', async () => {
	const bytes = recording('tone.mp3');
	const source = new BufferSource(Buffer.concat([bytes, bytes]));
	using input = new Input({ formats: ALL_FORMATS, source });
	const track = (await input.getPrimaryAudioTrack())!;
	expect(await track.computeDuration()).toBeGreaterThan(2);
	for await (const packet of new EncodedPacketSink(track).packets()) {
		expect(packet.sideData.audioEndTimestamp).toBeUndefined();
	}
});
