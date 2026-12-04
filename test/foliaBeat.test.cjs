// 轻量节拍检测器单测：能量超近期均值 + 上升沿 + 去抖，脉冲随时间衰减。
// 用 node --test test/foliaBeat.test.cjs 运行；不依赖 Web Audio。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'music', 'js', 'folia-beat.js'), 'utf8');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(src, sandbox);
const { createBeatDetector } = sandbox.module.exports;

test('稳定底噪不触发、瞬时上升沿触发且去抖、脉冲随时间衰减', () => {
    const d = createBeatDetector();
    let t = 1000;
    for (let i = 0; i < 50; i++) { d.detect(20, t); t += 16; }
    assert.equal(d.getPulse(), 0, '恒定能量不应判拍');

    d.detect(80, t + 16);
    assert.equal(d.getPulse(), 1, '能量跃升应判一拍');

    const afterBeat = d.getPulse();
    const firedAgain = d.detect(95, t + 32);
    assert.equal(firedAgain, false, '去抖窗口内不应重复触发');
    assert.ok(d.getPulse() < afterBeat, '非节拍帧脉冲继续衰减，不重置为 1');
    d.detect(30, t + 16 + 300);
    assert.ok(d.getPulse() < afterBeat, '脉冲应随时间衰减');
});

test('静音不判拍；reset 清空历史', () => {
    const d = createBeatDetector();
    for (let i = 0; i < 10; i++) d.detect(0, 1000 + i * 16);
    assert.equal(d.getPulse(), 0);
    d.reset();
    assert.equal(d.getPulse(), 0);
    d.detect(100, 2000);
    assert.equal(d.getPulse(), 1, 'reset 后首帧高能量应能触发');
});
