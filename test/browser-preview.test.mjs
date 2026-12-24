import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopPreview } from '../src/enhancements/browser-preview/desktop.mjs';
import { panelRoute, routeKey } from '../src/enhancements/browser-preview/adapter.mjs';
import { dimensions } from '../src/enhancements/browser-preview/channel.mjs';
import { clippedOffset } from '../src/enhancements/browser-preview/tabs.mjs';
import { point } from '../src/enhancements/browser-preview/input.mjs';

const storage = 'browser:11111111-1111-4111-8111-111111111111';
const request = { client: 'phone', conversationId: 'chat', browserTabId: 'tab', width: 390, height: 720 };
const key = routeKey('chat', 'tab');
const url = 'https://example.org/';

function setup() {
  const hosts = new Map();
  const manager = {
    pages: {
      getHost: (c,t) => hosts.get(routeKey(c,t)),
      hasRouteKey: k => hosts.has(k),
      getWebview(c,t,target) {
        assert.equal(target, url);
        const host = {
          webview: {
            isConnected: true, getURL: () => target, getWebContentsId: () => 4,
            executeJavaScript: async () => ['test',123],
            dataset: { browserSidebarConversationId: c, browserSidebarBrowserTabId: t }
          },
          isRegistered: true, sync(state) { this.state = state; }
        };
        hosts.set(routeKey(c,t),host);
        return host;
      }
    },
    snapshots: new Map(), tabPersistenceStates: new Map(),
    setPersistentBrowserStorageId(c,t,id) {
      this.tabPersistenceStates.set(routeKey(c,t), { browserStorageId: id });
    }
  };
  const api = desktopPreview(async () => manager);
  api.update({enhancements:{browserPreview:true}});
  return { api, manager, hosts };
}

test('只为本机已确认的网页导航创建隐藏视图，连接恢复后复用原标签', async () => {
  const { api, manager, hosts } = setup();
  api.host.registerBrowserPreview('phone', { ...request, pagePersistence: { browserStorageId: storage } });
  assert.equal(await api.host.resolveBrowserPreview(request), undefined);
  manager.snapshots.set(key, { tabType:'web', url:'app://-/index.html' });
  assert.equal(await api.host.resolveBrowserPreview(request), undefined);
  assert.equal(hosts.size, 0);
  manager.snapshots.set(key, { tabType:'web', url });
  const result = await api.host.resolveBrowserPreview(request);
  assert.equal(result.contents,4);
  const host=hosts.get(key);
  assert.equal(host.state.isVisible,false);
  assert.equal(host.state.shouldPaint,false);
  assert.equal(manager.tabPersistenceStates.get(key).browserStorageId,storage);
  assert.equal(await api.host.resolveBrowserPreview({ ...request, contents: 5 }),undefined);
  api.host.releaseBrowserPreview('phone');
  assert.equal((await api.host.resolveBrowserPreview(request)).contents,4);
  assert.equal(hosts.get(key),host);
  // 短暂的原生标签缩略图不能被识别成其他窗口接管。
  host.isTabCaptureActive=true;
  const thumbnail=await api.host.resolveBrowserPreview({ ...request, contents:4 });
  assert.equal(thumbnail.contents,4);
  assert.equal(thumbnail.capturing,true);
  host.isTabCaptureActive=false;
  host.isBrowserUseActive=true;
  assert.equal((await api.host.resolveBrowserPreview(request)).busy,true);
  api.dispose();
  assert.equal(await api.host.resolveBrowserPreview(request),undefined);
});

test('相同标签标识跨会话出现时，面板不可绑定到猜测的会话', () => {
  const { manager }=setup();
  manager.tabPersistenceStates.set(key,{browserStorageId:storage});
  assert.equal(panelRoute(manager,'tab').conversationId, 'chat');
  manager.tabPersistenceStates.set(routeKey('other','tab'), {browserStorageId:'other'});
  assert.equal(panelRoute(manager,'tab'),undefined);
  manager.pages.getWebview('other','tab',url).sync({isVisible:true});
  assert.equal(panelRoute(manager,'tab').conversationId,'other');
});

test('横竖屏坐标按预览容器计算，隐藏及超大面板不会产生无界画面', () => {
  const rect = (width,height) => ({getBoundingClientRect:()=>({width,height})});
  assert.deepEqual(dimensions(rect(390,730)),{width:390,height:730});
  assert.deepEqual(dimensions(rect(730,390)),{width:730,height:390});
  assert.equal(dimensions(rect(0,730)),null);
  const big = dimensions(rect(4000,3000));
  assert.ok(big.width*big.height<=2100000);
  assert.deepEqual(point({left:500,top:100,width:390,height:730},{clientX:695,clientY:465}),{x:0.5,y:0.5});
});

test('只对可识别并遮挡标签的标题栏裁切应用偏移', () => {
  assert.equal(clippedOffset('inset(-32px 40px -32px 184px)', 8, 0),176);
  assert.equal(clippedOffset('inset(-32px 40px -32px 184px)', 230, 0),0);
  assert.equal(clippedOffset('inset(0px 36px)', 20, 10),26);
  assert.equal(clippedOffset('inset(0px 12%)', 0, 0),0);
  assert.equal(clippedOffset('none', 0, 0),0);
});
