import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validTeamMedia } from '../src/team-media-format.mjs';
import { contentPreview } from '../src/team-message-preview.mjs';

import { wav, playableVideo, fragmentedVideo, audioFirstVideo, hybridVideo } from './support/team-media-fixtures.mjs';

const box = (kind, ...payload) => {
  const body = Buffer.concat(payload), prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(body.length + 8); prefix.write(kind, 4);
  return Buffer.concat([prefix, body]);
};
const video = (kind = 'avc1', includeHeader = true, configuration = [1, 66, 0, 30, 255, 225, 0, 1, 103, 1, 0, 1, 104]) => {
  const codec = includeHeader ? box('avcC', Buffer.from(configuration)) : Buffer.alloc(0);
  const entry = box(kind, Buffer.alloc(78), codec);
  const stsd = box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), entry);
  const track = box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from('vide')), box('minf', box('stbl', stsd))));
  return Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0')), box('mdat', Buffer.from([1])), box('moov', track)]);
};

test('Teams voice accepts exactly 60 seconds and rejects empty, forged and truncated WAV', () => {
  const limit = wav(60 * 16_000);
  assert.equal(validTeamMedia('audio/wav', limit), true);
  assert.equal(validTeamMedia('audio/wav', wav(60 * 16_000 + 1)), false);
  assert.equal(validTeamMedia('audio/wav', wav(0)), false);
  assert.equal(validTeamMedia('audio/wav', limit.subarray(0, -1)), false);
  const wrongRate = wav(16);
  wrongRate.writeUInt32LE(44_100, 24);
  assert.equal(validTeamMedia('audio/wav', wrongRate), false);
});

test('Teams video needs a complete MP4 container and H.264 sample description', () => {
  assert.equal(validTeamMedia('video/mp4', playableVideo()), true);
  assert.equal(validTeamMedia('video/mp4', fragmentedVideo()), true);
  assert.equal(validTeamMedia('video/mp4', video()), false);
  for (const bytes of [playableVideo(), fragmentedVideo()]) {
    const media = bytes.indexOf('mdat') + 4;
    bytes.writeUInt32BE(0xffffffff, media);
    assert.equal(validTeamMedia('video/mp4', bytes), false);
  }
  assert.equal(validTeamMedia('video/mp4', video('hvc1')), false);
  assert.equal(validTeamMedia('video/mp4', video('avc1', false)), false);
  assert.equal(validTeamMedia('video/mp4', video('avc1', true, [1, 66, 0, 30, 255, 225, 0, 9, 103])), false);
  assert.equal(validTeamMedia('video/mp4', video().subarray(0, -1)), false);
  assert.equal(validTeamMedia('video/mp4', wav(48)), false);
});

test('Teams video checks AAC descriptors and reads fragment offsets after the first track', () => {
  const audioFirst = audioFirstVideo();
  assert.equal(validTeamMedia('video/mp4', audioFirst), true);
  const codec = audioFirst.indexOf(Buffer.from([0x40, 0x15]), audioFirst.indexOf('esds'));
  assert.ok(codec > 0);
  audioFirst[codec] = 0x6b; // MPEG-1 audio with the same mp4a box type.
  assert.equal(validTeamMedia('video/mp4', audioFirst), false);
});

test('Teams video checks samples in later fragments even when the movie has an initial sample table', () => {
  const hybrid = hybridVideo();
  assert.equal(validTeamMedia('video/mp4', hybrid), true);
  const fragmentData = hybrid.indexOf('mdat', hybrid.indexOf('moof')) + 4;
  assert.ok(fragmentData > 4);
  hybrid.writeUInt32BE(0xffffffff, fragmentData);
  assert.equal(validTeamMedia('video/mp4', hybrid), false);
});

test('mixed message previews use one list and skip recalled media', () => {
  assert.equal(contentPreview('', [{ name: 'notes.pdf' }, { name: 'voice.wav' }, { name: 'video.mp4', revoked: true }]), 'notes.pdf, voice.wav');
  assert.equal(contentPreview(' caption ', [{ name: 'voice.wav' }]), 'caption');
});
