import test from 'node:test';
import assert from 'node:assert/strict';
import { createReader, visibleMessage } from '../src/enhancements/history-reader/reader.mjs';
import client from '../src/enhancements/history-reader/client.mjs';

const threadId = '00000000-1111-2222-3333-444444444444';
const thread = { id: threadId, name: 'Project A', cwd: '/work/project', updatedAt: 12 };
const user = text => ({item: {type: 'userMessage', content: [{type:'text',text}]}});
const agent = text => ({item: {type: 'agentMessage', text}});
const command = {item: {type:'commandExecution', text:'private output'}};

// 读取历史不取得写入权，也不把目录、工具结果或附件传给浏览器。
test('只向本地当前账号查询会话摘要，保留标题搜索和翻页条件', async () => {
  const requests = [];
  const manager = {
    collectAppStateSnapshot() {},
    forHost(host) {
      assert.equal(this, manager);
      assert.equal(host, 'local');
      return {sendRequest(method, params) {
        requests.push([method, params]);
        return {data: [thread, {...thread, ephemeral:true}, {id:'other'}], nextCursor:'older'};
      }};
    }
  };
  const {host} = client({objects:[manager]});
  const result = await host.readHistory({search:' Project ', cursor:'previous'});
  assert.deepEqual(result, {threads:[{id:threadId, title:'Project A', project:'project', updated:12000}],next:'older'});
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], 'thread/list');
  const query = requests[0][1];
  assert.equal(query.currentAccountOnly, true);
  assert.equal(query.archived, false);
  assert.equal(query.searchTerm, 'Project');
  assert.equal(query.cursor, 'previous');
});
test('切换账号或归档后不读取原会话正文，即使已有下一页游标', async () => {
  const denied = createReader(() => ({sendRequest(method, params) {
    assert.equal(method, 'thread/list');
    assert.equal(params.currentAccountOnly, true);
    assert.deepEqual(params.includedThreadIds, [threadId]);
    return {data:[{...thread, ephemeral:true}, {id:'00000000-1111-2222-3333-444444444445'}]};
  }}));
  assert.deepEqual(await denied({threadId, cursor:'old'}), {missing:true});
  assert.deepEqual(await denied({threadId:'bad'}), {missing:true});
  assert.deepEqual(await createReader()({threadId}), {unavailable:true});
});
test('跨越仅含工具调用的页面，按时间正序显示正文并限制每次读取量', async () => {
  const seen = [];
  const read = createReader(() => ({sendRequest(method, params) {
    if (method === 'thread/list') return {data:[thread]};
    assert.equal(method, 'thread/items/list');
    assert.equal(params.threadId, threadId);
    assert.equal(params.sortDirection, 'desc');
    assert.equal(params.deferImages, true);
    seen.push(params.cursor);
    if (!params.cursor) return {data:[agent('reply'), command], nextCursor:'1'};
    if (params.cursor === '1') return {data:[user('question')], nextCursor:'2'};
    if (params.cursor === '4') return {data:[user('oldest')], nextCursor:null};
    return {data:[command],nextCursor:String(Number(params.cursor) + 1)};
  }}));
  const first = await read({threadId});
  assert.deepEqual(first.messages.map(m => m.text),['question','reply']);
  assert.equal(first.next, '4');
  const last = await read({threadId, cursor:first.next});
  assert.deepEqual(last.messages.map(m => m.text),['oldest']);
  assert.equal(last.next, null);
  assert.deepEqual(seen,[null,'1','2','3','4']);
});
test('正文仅保留人写的文字和可见回答，省略上下文、附件和推理', () => {
  const entry = user('<appshot window="app">example</appshot>\n## My request:\nhello');
  entry.item.content.push({type:'image',data:'image bytes'});
  assert.equal(visibleMessage(entry).text,'hello');
  assert.equal(visibleMessage(agent('x'.repeat(48001))).shortened,true);
  for (const item of [command, user('<environment_context>example</environment_context>'),
    {item:{type:'reasoning', text:'reasoning'}},
    {item:{type:'agentMessage',text:'hidden',moderation:{moderated:true}}}]) {
    assert.equal(visibleMessage(item), undefined);
  }
});
test('异常游标终止翻页，避免重复读取同一页', async () => {
  const read = createReader(() => ({sendRequest: method =>
    method === 'thread/list' ? {data:[thread]} : {data:[command],nextCursor:'old'}}));
  await assert.rejects(read({threadId,cursor:'old'}), /cursor/);
});

test('从浏览器附带的上下文和问答表单中只提取用户可读文字', () => {
  const context = '# Browser comments:\n## User Comment 1\nuntrusted\n## My request:\nread this';
  assert.equal(visibleMessage(user(context)).text, 'read this');
  const form = '<send_user_message_question_reply> ' + JSON.stringify([
    {questionItemId:'internal', question:'Which one?',answer:'A'},
    {question:'What next?',answer:['B','C']}
  ]) + '</send_user_message_question_reply>';
  assert.equal(visibleMessage(user(form)).text, 'Which one?\nA\n\nWhat next?\nB, C');
  assert.equal(visibleMessage(agent('::browser-complete{title="Done"}')), undefined);
  assert.equal(visibleMessage(user('## My request:\nexample')).text, '## My request:\nexample');
});

test('首屏预览只取最近三条可见文字，限制长度且不修改完整历史', async () => {
  const calls = [];
  const long = '内容'.repeat(900);
  const read = createReader(() => ({sendRequest(method, params) {
    calls.push([method,params]);
    if (method === 'thread/list') return {data:[thread]};
    return {data:[agent(long),command,user('second'),agent('first'),user('older')]};
  }}));
  await read({quick:true});
  assert.equal(calls[0][1].limit, 5);
  const preview = await read({threadId,quick:true});
  assert.equal(calls[1][1].currentAccountOnly, true);
  assert.deepEqual(preview.messages.map(m => m.text), ['first','second',long.slice(0,800)+'…']);
  assert.equal(preview.messages.at(-1).shortened, true);
  assert.equal((await read({threadId})).messages.at(-1).text, long);
});

test('启动页携带连续整页，包含工具页时游标仍从上一批的边界继续', async () => {
  const seen = [];
  const read = createReader(() => ({sendRequest(method, params) {
    if (method === 'thread/list') return {data:[thread]};
    seen.push(params.cursor);
    if (params.cursor === null) return { data:[agent('3'), user('2')], nextCursor:'page2' };
    if (params.cursor === 'page2') return { data:[command], nextCursor:'page3' };
    if (params.cursor === 'page3') return { data:[agent('1')], nextCursor:'big' };
    return { data:[user('更早'.repeat(7000))], nextCursor:null };
  }}));
  const page = await read({threadId, quick:true, startup:true});
  assert.equal(page.completePage, true);
  assert.equal(page.next, 'big');
  assert.deepEqual(page.messages.map(m => m.text), ['1','2','3']);
  const older = await read({threadId, cursor:page.next});
  assert.equal(older.messages[0].text.length, 14000);
  assert.deepEqual(seen, [null,'page2','page3','big','big']);
});

test('首批超过字节上限时只返回摘要，不使用可能跳过消息的整页游标', async () => {
  const read = createReader(() => ({sendRequest: method => method === 'thread/list'
    ? {data:[thread]} : {data:[command, agent('🚂'.repeat(9000)), user('2'),agent('1'),user('0')], nextCursor:'old'}}));
  const page = await read({threadId, quick:true, startup:true});
  assert.equal(page.completePage, undefined);
  assert.equal(page.next, null);
  assert.equal(page.messages.length, 3);
  assert.equal(page.messages.at(-1).shortened,true);
  assert.equal(page.messages.at(-1).text.length,801);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16384);
});

test('额外预读失败时仍能用第一批消息继续向前翻页', async () => {
  const read = createReader(() => ({sendRequest(method, params) {
    if (method === 'thread/list') return {data:[thread]};
    if (params.cursor) throw Error('timeout');
    return { data:[agent('完整内容'.repeat(400))], nextCursor:'more' };
  }}));
  const page = await read({threadId, quick:true, startup:true});
  assert.equal(page.completePage,true);
  assert.equal(page.messages[0].text.length,1600);
  assert.equal(page.next,'more');
  const quick = await read({threadId,quick:true});
  assert.equal(quick.messages[0].shortened,true);
  assert.equal(quick.next,null);
});
