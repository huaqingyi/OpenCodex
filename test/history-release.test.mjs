import test from 'node:test';
import assert from 'node:assert/strict';
import { idleRelease, hostBusy } from '../src/enhancements/history-reader/release.mjs';
import { createReader } from '../src/enhancements/history-reader/reader.mjs';

const id = '00112233-4455-6677-8899-aabbccddeeff';
const another = '10112233-4455-6677-8899-aabbccddeeff';
const idle = {id, status:{type:'idle'}};

// 无权限、已归档、未加载或进行中的对话，均不得执行退订。
function sample({loaded = [id], threads = [idle], busy = () => false, status = 'unsubscribed'} = {}) {
  const calls = [];
  const forHost = host => {
    assert.equal(host,'local');
    return {sendRequest(method,params) {
      calls.push(method);
      if (method === 'thread/loaded/list') return {data:loaded};
      if (method === 'thread/list') {
        assert.equal(params.currentAccountOnly,true);
        assert.equal(params.archived,false);
        assert.deepEqual(params.includedThreadIds,[id]);
        return {data:threads};
      }
      assert.equal(method,'thread/unsubscribe');
      assert.deepEqual(params,{threadId:id});
      return {status};
    }};
  };
  return {release:idleRelease(forHost,busy), calls, forHost};
}

test('空闲订阅按当前账号与本窗口状态复查，重复点击只退订一次', async () => {
  const {release, calls} = sample();
  const actions = await Promise.all([release(id),release(id)]);
  assert.deepEqual(actions,['unsubscribed','busy']);
  assert.deepEqual(calls,['thread/loaded/list','thread/list','thread/unsubscribe']);
  assert.equal(await sample({status:'notSubscribed'}).release(id),'unavailable');
  assert.equal(await sample({status:'notLoaded'}).release(id),'unavailable');
});

test('任务开始、桌面打开、其他网页接入及不可见情况都不允许退订', async () => {
  let checks = 0;
  for (const options of [
    {loaded:[another]}, {busy:()=>true}, {threads:[]}, {threads:[{...idle,id:another}]},
    {threads:[{...idle,ephemeral:true}]}, {busy:()=>++checks>1},
    ...['systemError','active','notLoaded',undefined].map(type=>({threads:[{id,status:{type}}]}))
  ]) {
    const {release,calls} = sample(options);
    assert.notEqual(await release(id),'unsubscribed');
    assert.equal(calls.includes('thread/unsubscribe'),false);
  }
  assert.equal(hostBusy(id),true);
});

test('侧栏按实际会话查索引，不展开正文，不泄漏标题和目录', async () => {
  const {forHost,calls} = sample({threads:[{...idle,name:'private',cwd:'project'}, {id:another}]});
  const read = createReader(forHost);
  assert.deepEqual(await read({threadIds:[id,id]}),{threads:[{id,state:'idle'}]});
  for (const threadIds of [[],[false],['bad'],Array(101).fill(id)]) {
    assert.deepEqual(await read({threadIds}),{unavailable:true});
  }
  assert.deepEqual(calls,['thread/list']);
});
