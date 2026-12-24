import test from 'node:test';
import assert from 'node:assert/strict';
import { startupHistory } from '../src/browser/startup-history.mjs';
import { phoneGestures } from '../src/browser/phone-gestures.mjs';
import { recentChatUrl, useWebLoader } from '../src/browser/startup-layout.mjs';
import { readingLinks } from '../src/enhancements/history-reader/links.mjs';

const id = '00112233-4455-6677-8899-aabbccddeeff';
const other = '00001111-2222-3333-4444-555566667777';

test('最近会话总是由直链复核，旧的占用记录不会固定成只读页', () => {
  for (const row of [{id}, {id, state:'active'}, {id, otherWriter:true}])
    assert.equal(recentChatUrl(row), '/c/' + id);
  for (const invalid of [null, {id:'../'}, {id:id + '/edit'}, {id:[id]}])
    assert.equal(recentChatUrl(invalid), null);
});

test('WebKit 启动只交接解析完的空占位，保留已挂载的页面、登录和窗口切换', t => {
  const doc = globalThis.document = new EventTarget();
  t.after(() => delete globalThis.document);
  let removed = 0;
  const loader = {
    matches: () => true,
    querySelector: selector => selector === '[data-startup-surface]' ? {} : null,
    remove: () => removed++
  };
  const root = {childElementCount:1, firstElementChild:loader};
  doc.getElementById = key => key === 'root' ? root : null;
  const panel = {isConnected:true};
  doc.readyState = 'loading';
  useWebLoader(panel, {});
  assert.equal(removed,0);
  doc.readyState = 'interactive';
  doc.dispatchEvent(new Event('readystatechange'));
  assert.equal(removed,1);
  for (const changed of [{inert:true}, {childElementCount:2}, {firstElementChild:null},
    {firstElementChild:{...loader,matches:()=>false}}, {firstElementChild:{...loader,querySelector:()=>({})}}]) {
    doc.getElementById = () => ({...root,...changed});
    useWebLoader(panel, {});
  }
  doc.getElementById = () => root;
  useWebLoader({isConnected:false},{});
  assert.equal(removed,1);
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

test('侧栏沿用原生导航和排版，只有收到其他窗口占用信号时才重新检查直链', async t => {
  const doc = globalThis.document = new EventTarget(), routes = [];
  const original = globalThis.fetch;
  globalThis.location = {assign: url => routes.push(url)};
  const makeRow = value => ({
    dataset: {appActionSidebarThreadId:'local:' + value},
    closest(selector) { return selector.startsWith('[data-app-action-sidebar-thread-id]') ? this : null; },
    append() { assert.fail('侧栏不应添加标签'); }
  });
  const rows = [makeRow(id), makeRow(other)];
  doc.querySelectorAll = () => rows;
  doc.querySelector = () => null;
  globalThis.fetch = async () => ({ok:true,json:async()=>({threads:[{id},{id:other,otherWriter:true}]})});
  const links = readingLinks();
  t.after(() => {
    links.dispose();
    globalThis.fetch = original;
    delete globalThis.document;
    delete globalThis.location;
  });
  links.update({enhancements:{historyReader:true}});
  await new Promise(resolve => setImmediate(resolve));
  const click = (target, ctrlKey = false) => {
    const event = new Event('click',{cancelable:true});
    Object.defineProperties(event,{target:{value:target},ctrlKey:{value:ctrlKey}});
    return doc.dispatchEvent(event);
  };
  assert.equal(click(rows[0]),true);
  assert.equal(click(rows[1], true),true);
  assert.deepEqual(routes,[]);
  assert.equal(click(rows[1]),false);
  assert.deepEqual(routes,['/c/' + other]);
});

test('预览里的双指手势和底部回弹不能阻止交接，真实上翻保留阅读位置', t => {
  const path = '/c/' + id;
  globalThis.location = {pathname:path};
  globalThis.document = {createElement: () => ({})};
  t.after(() => { delete globalThis.document; delete globalThis.location; });
  const open = {}, more = {}, controller = new AbortController();
  const panel = {querySelector: key => key === '[data-earlier]' ? more : open};
  const pages = startupHistory(panel, zh => zh, path, {signal:controller.signal}, () => {}, () => {});
  const box = Object.assign(new EventTarget(), {append() {}, scrollHeight:1250,clientHeight:350,scrollTop:900});
  pages.render(id,box,{messages:[{role:'user',text:'test'}]});
  box.dispatchEvent(Object.assign(new Event('touchmove'),{touches:[{},{}]}));
  for (const top of [900,917,898]) {
    box.scrollTop = top;
    box.dispatchEvent(new Event('scroll'));
    assert.equal(pages.hold(true,false),false);
    assert.equal(open.hidden,true);
  }
  box.scrollTop = 760;
  box.dispatchEvent(new Event('scroll'));
  assert.equal(pages.hold(true,false),true);
  assert.equal(open.hidden,false);
  open.onclick();
  assert.equal(pages.hold(true,false),false);
  controller.abort();
});
