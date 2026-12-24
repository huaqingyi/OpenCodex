import test from 'node:test';
import assert from 'node:assert/strict';
import {historyTail} from '../src/enhancements/history-reader/tail.mjs';
import {createReader} from '../src/enhancements/history-reader/reader.mjs';

const thread = { id:'00112233-4455-6677-8899-aabbccddeeff', status:{type:'active'} };
const record = (identity, text = 'same') => ({identity, message:{role:'assistant',text,at:null,shortened:false}});
const base = [record('1'),record('2'),record('3'),record('4'),record('5')];
function example() {
  let n = 0, now = 0;
  const tail = historyTail(() => now, () => String(++n));
  const sync = (key, rows = base, scope = 'page', id = thread.id, next = 'older') => tail.sync(scope,key,{id},rows,next);
  const initial = sync();
  return {tail, sync, key:initial.revision, expire:()=>{now=301000;}};
}

test('刷新仅回送末尾改写和新增，保留重复文本和缺失时间的真实身份', () => {
  const {sync,key} = example();
  const unchanged = sync(key);
  assert.deepEqual(unchanged.messages, []);
  assert.equal(unchanged.revision,key);
  const updated = [...base.slice(1,3),record('4','edited'),record('5','generating'),record('6')];
  const diff = sync(key,updated);
  assert.equal(diff.remove,2);
  assert.deepEqual(diff.messages,updated.slice(-3).map(row => row.message));
  assert.equal(diff.next,undefined);
  const append = sync(diff.revision,[...updated,record('7')]);
  assert.equal(append.remove,0);
  assert.deepEqual(append.messages,[record('7').message]);
});

test('历史重排、撤回、过期、切换身份和不完整锚点都可以重取第一页', () => {
  for (const rows of [[...base].reverse(),[record('1','old'),...base.slice(1)],
    base.slice(0,3), [record('1'), record('1')], [record(null)], [record('z','a'.repeat(192001))], []]) {
    const {sync,key} = example();
    const fresh = sync(key,rows);
    assert.equal(fresh.remove,undefined);
    assert.equal(fresh.next,'older');
    assert.equal(fresh.messages.length,rows.length);
  }
  const {sync,key,expire,tail} = example();
  assert.equal(sync(key,base,'another').remove,undefined);
  assert.equal(sync(key,base,'page','another').remove,undefined);
  assert.equal(sync(key).remove,0);
  expire();
  const page = sync(key);
  assert.equal(page.remove,undefined);
  tail.forget('page');
  assert.equal(sync(page.revision).remove,undefined);
});

test('正常请求和增量请求都复核账号，权限撤销后原版本无法复用', async () => {
  let allowed = true, calls = 0;
  const host = () => ({sendRequest(method, params) {
    if (method === 'thread/list') {
      assert.equal(params.currentAccountOnly,true);
      assert.equal(params.archived,false);
      return {data: allowed ? [thread] : []};
    }
    assert.equal(method,'thread/items/list');
    calls++;
    return {data:base.map(row => ({turnId:'turn',item:{type:'agentMessage',id:row.identity,text:'hello'}}))};
  }});
  const read = createReader(host,example().tail);
  const args = {threadId:thread.id,scope:'login'};
  const {revision} = await read(args);
  assert.ok(revision);
  assert.equal((await read({...args,revision})).messages.length,0);
  allowed=false;
  assert.equal((await read({...args,revision})).missing,true);
  assert.equal(calls,2);
  allowed=true;
  assert.equal((await read({...args,revision})).messages.length,5);
});
