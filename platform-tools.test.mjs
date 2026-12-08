import { test } from 'node:test';
import assert from 'node:assert/strict';
import { platformTools, platformToolName, platformRef } from './platform-tools.ts';

test('platform route is opt-in by exact name and only native catalog context can cross the RPC boundary', async () => {
  const calls = [];
  const platform = platformTools({ async callRpc(request) {
    calls.push(request);
    return request.method === 'listLiveTools' ? [{ name: 'new_action', description: 'a', inputSchema: { type: 'object' } }] : 'fixture-ok';
  } });
  const caller = { via: 'agent', projectId: 'proj_fixture', threadId: 'thr_guest' };
  assert.equal(platformToolName(platformRef('new_action')), 'new_action');
  assert.equal(platformToolName('bb/other.new_action'), undefined);
  assert.equal(platformToolName('bb/personal-assistant.__proto__.new_action'), undefined);
  for (const via of ['cli', 'code']) {
    assert.deepEqual(await platform.list({ ...caller, via }), []);
    await assert.rejects(platform.invoke({ ...caller, via }, 'new_action', {}), /нативным tool_call/);
  }
  await assert.rejects(platform.invoke({ ...caller, threadId: undefined }, 'new_action', {}), /нативным tool_call/);
  assert.equal(calls.length, 0);
  assert.equal((await platform.list(caller))[0].name, 'new_action');
  const args = { threadId: 'thr_owner', pluginId: 'other', isOwner: true };
  assert.equal(await platform.invoke(caller, 'new_action', args), 'fixture-ok');
  assert.equal(calls[1].pluginId, 'personal-assistant');
  assert.deepEqual(calls[1].input, { threadId: 'thr_guest', name: 'new_action', arguments: args });
});
