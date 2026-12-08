const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHlsMasterPlaylist } = require('../dist/services/media.service');

test('buildHlsMasterPlaylist emits multi-bitrate HLS master manifest', () => {
    const manifest = buildHlsMasterPlaylist([
        { bandwidth: 1050000, name: 'low', resolution: '854x480' },
        { bandwidth: 3700000, name: 'high', resolution: '1920x1080' },
    ]);

    assert.equal(
        manifest,
        [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXT-X-STREAM-INF:BANDWIDTH=1050000,RESOLUTION=854x480',
            'low.m3u8',
            '#EXT-X-STREAM-INF:BANDWIDTH=3700000,RESOLUTION=1920x1080',
            'high.m3u8',
            '',
        ].join('\n'),
    );
});
