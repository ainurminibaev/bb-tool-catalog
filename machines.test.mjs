import test from 'node:test';
import assert from 'node:assert/strict';
import { machineRow, machinesText, parseIoregLock, parseMacScreen } from './machines.ts';

const now = Date.parse('2026-11-25T08:00:00Z');
const host = (over = {}) => ({ id: 'host_a', name: 'Машина А', status: 'connected', lastSeenAt: now - 5_000, ...over });

test('off line: the fact, never a try', () => {
  const r = machineRow(host({ status: 'disconnected', lastSeenAt: now - 3 * 3600_000 }), null, now);
  assert.equal(r.online, false); assert.equal(r.ready, false); assert.equal(r.answers, null);
  assert.match(r.state, /^не на связи, последний раз 3 ч назад/);
});

test('on line by BB but does not run commands (asleep): not ready, said so', () => {
  const r = machineRow(host(), 'timeout', now);
  assert.equal(r.answers, false); assert.equal(r.ready, false);
  assert.match(r.state, /числится на связи, но команды не выполняет/);
});

test('a server without a screen; a Mac awake, asleep, locked, nobody logged in, unknown', () => {
  assert.equal(machineRow(host(), { platform: 'linux' }, now).state, 'на связи, отвечает');
  assert.equal(machineRow(host(), { platform: 'linux', screen: null }, now).ready, true);
  const mac = screen => machineRow(host(), { platform: 'darwin', screen }, now);
  assert.match(mac({ display: 'on', locked: false, user: true }).state, /готова к работе/);
  assert.equal(mac({ display: 'asleep', locked: false, user: true }).state.startsWith('на связи, экран спит'), true);
  assert.equal(mac({ display: 'asleep', locked: false, user: true }).ready, false);
  assert.match(mac({ display: 'on', locked: true, user: true }).state, /вход заблокирован/);
  assert.match(mac({ display: 'on', locked: false, user: false }).state, /никто не вошёл/);
  assert.match(mac(undefined).state, /спит ли экран — узнать не удалось/);
});

test('parsing what the Mac says, read only', () => {
  assert.deepEqual(parseMacScreen('{"asleep":true,"locked":false,"user":true}\n'), { display: 'asleep', locked: false, user: true });
  assert.equal(parseMacScreen('null'), undefined, 'no GUI session for the daemon');
  assert.equal(parseMacScreen(''), undefined);
  assert.equal(parseIoregLock('| "IOConsoleUsers" = ({"CGSSessionScreenIsLocked"=Yes,"kCGSSessionOnConsoleKey"=Yes})'), true);
  assert.equal(parseIoregLock('"CGSSessionScreenIsLocked"=No'), false);
  assert.equal(parseIoregLock('nothing'), undefined);
  assert.equal(machinesText([]), 'Машин нет');
});
