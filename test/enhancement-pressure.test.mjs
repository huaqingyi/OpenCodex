import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderQueue } from '../src/enhancements/shared/render-queue.mjs';
import { walkValues, shareMessageWalk } from '../src/enhancements/shared/messages.mjs';
import { turnRoutes } from '../src/enhancements/smart-routing/turns.mjs';

test('超长数组、循环引用和嵌套分发保留顺序，退出后释放本次遍历', () => {
  const data = Array(250000).fill(null);
  let reads = 0;
  const nested = { get record() { reads++; return { valid: true }; } };
  data.push(nested, data);
  const inspect = root => {
    const result = [];
    walkValues(root, item => result.push(item.valid ?? false));
    return result;
  };
  shareMessageWalk(data, () => {
    assert.deepEqual(inspect(data), [false, false, true]);
    shareMessageWalk([1], () => assert.deepEqual(inspect([1]), [false]));
    assert.deepEqual(inspect(data), [false, false, true]);
    assert.equal(reads, 1);
  });
  data.push({valid: 'next'});
  assert.deepEqual(inspect(data), [false, 'next', false, true]);
  assert.equal(reads, 2);
});

test('流式正文和回执不触发选路刷新，保留乱序结束和回调释放', () => {
  let paints = 0;
  const routes = turnRoutes(() => paints++, () => {});
  const send = (method, turnId) => routes.observe(['push', {method, params: {threadId:'t', turnId}}]);
  send('turn/started','a');
  for (let i = 0; i < 3000; i++) {
    send('item/agentMessage/delta','a');
    routes.observe(['release', i]);
  }
  assert.equal(paints, 1);
  send('turn/started','b');
  send('turn/completed','a');
  assert.equal(routes.activeTurns.get('t'),'b');
  send('turn/interrupted','b');
  assert.equal(routes.activeTurns.size, 0);
  assert.equal(paints, 3);
});

test('持续变动合并并执行尾帧，悬停不需等候，销毁时撤销定时器与绘制', () => {
  // 用单调时钟模拟 2 秒 120Hz 的正文变化，计时器和逐帧回调独立推进。
  let now = 0, next = 0;
  const timers = new Map(), frames = new Map(), draws = [];
  const clock = {
    performance: { now: () => now },
    requestAnimationFrame(fn) { frames.set(++next, fn); return next; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(fn, ms) { timers.set(++next, {fn, at: now + ms}); return next; },
    clearTimeout(id) { timers.delete(id); }
  };
  function run(at) {
    now = at;
    for (const [id, {fn, at}] of timers) if (now >= at) { timers.delete(id); fn(); }
    const callbacks = Array.from(frames.values());
    frames.clear();
    for (const fn of callbacks) fn();
  }
  const queue = renderQueue(ids => draws.push([now, ids && [...ids]]), clock);
  for (let i = 0; i < 240; i++) {
    queue.changed();
    if (i === 2) { queue.schedule('hover'); queue.schedule('hover'); }
    run(i * 1000 / 120);
  }
  run(2100);
  assert.deepEqual(draws[0],[0,null]);
  assert.deepEqual(draws[1],[2000/120,['hover']]);
  assert.ok(draws.length <= 22 && draws.length >= 19);
  assert.ok(draws.at(-1)[0] >= 1990);
  queue.changed();
  queue.schedule('another');
  queue.dispose();
  assert.equal(frames.size + timers.size, 0);
});
