import test from 'node:test';
import assert from 'node:assert/strict';
import { phoneGestures } from '../src/browser/phone-gestures.mjs';
import { useWebLoader } from '../src/browser/startup-layout.mjs';

test('交接原生占位后首次挂载即释放，不接管窗口切换、已挂载或已有对话框的页面', t => {
  const doc = new EventTarget();
  let removed = 0, moved = 0, callback, disconnected = 0;
  globalThis.MutationObserver = class {
    constructor(fn) { callback = fn; }
    observe(node) { assert.equal(node, root); }
    disconnect() { disconnected++; }
  };
  t.after(() => delete globalThis.MutationObserver);
  const loader = {
    matches: () => true,
    querySelector: s => s === '[data-startup-surface]' ? {} : null,
    remove: () => removed++
  };
  const root = {
    childElementCount:1, firstElementChild:loader,
    before(node) { assert.equal(node,loader); moved++; this.childElementCount = 0; }
  };
  doc.getElementById = key => key === 'root' ? root : null;
  doc.readyState = 'loading';
  useWebLoader(doc);
  assert.equal(moved,0);
  doc.readyState = 'interactive';
  doc.dispatchEvent(new Event('readystatechange'));
  callback();
  assert.equal(removed,0);
  root.childElementCount = 1;
  callback();
  assert.equal(removed,1);
  assert.equal(disconnected,1);
  for (const changed of [{inert:true}, {childElementCount:2}, {firstElementChild:null},
    {firstElementChild:{...loader,matches:()=>false}}, {firstElementChild:{...loader,querySelector:()=>({})}}]) {
    doc.getElementById = () => ({...root,...changed});
    useWebLoader(doc);
  }
  doc.getElementById = () => root;
  doc.readyState = 'complete';
  useWebLoader(doc);
  assert.equal(moved,1);
});

test('手机竖横屏限制双指，保留单指滚动和桌面手势，屏幕切换后恢复', () => {
  const doc = new EventTarget(), win = new EventTarget(), narrow = new EventTarget(), touch = new EventTarget();
  let guard = false;
  doc.documentElement = { toggleAttribute: (_,value) => {guard = value;} };
  win.matchMedia = q => q.includes('pointer') ? touch : narrow;
  win.screen = {width:390,height:844};
  win.navigator = {maxTouchPoints:5};
  narrow.matches = touch.matches = true;
  const dispose = phoneGestures(win,doc);
  const allowed = (name, length) => doc.dispatchEvent(Object.assign(new Event(name,{ cancelable:true }),{touches:{length}}));
  function verify(active) {
    assert.equal(guard,active);
    assert.equal(allowed('touchstart',1),true);
    assert.equal(allowed('touchmove',1),true);
    assert.equal(allowed('touchstart',2),!active);
    assert.equal(allowed('gesturestart'),!active);
    assert.equal(allowed('gesturechange'),!active);
    assert.equal(allowed('wheel'),true);
  }
  verify(true);
  narrow.matches = false;
  win.screen = {width:844,height:390};
  narrow.dispatchEvent(new Event('change'));
  verify(true);
  win.screen = {width:1366,height:1024};
  win.dispatchEvent(new Event('pageshow'));
  verify(false);
  narrow.matches = true;
  touch.matches = false;
  win.navigator.maxTouchPoints = 0;
  touch.dispatchEvent(new Event('change'));
  verify(false);
  touch.matches = true;
  touch.dispatchEvent(new Event('change'));
  verify(true);
  dispose();
  win.dispatchEvent(new Event('pageshow'));
  verify(false);
});
