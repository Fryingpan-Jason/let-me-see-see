import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTaskId, normalizeWinPath, resolveDataDir, ValidationError } from '../../src/shared/paths.js';

test('normalizeWinPath：agy 前导斜杠、正斜杠、盘符大小写、尾部分隔符', () => {
  assert.equal(normalizeWinPath('/d:/Develop/Projects/AgentHub/src/a.ts'), 'd:\\Develop\\Projects\\AgentHub\\src\\a.ts');
  assert.equal(normalizeWinPath('D:\\Develop\\x\\'), 'd:\\Develop\\x');
  assert.equal(normalizeWinPath('D:/a//b/./c/../d'), 'd:\\a\\b\\d');
  assert.equal(normalizeWinPath('/D:/'), 'd:\\');
  assert.equal(normalizeWinPath('d:\\'), 'd:\\');
  assert.equal(normalizeWinPath('  C:\\Users\\x  '), 'c:\\Users\\x');
  assert.equal(normalizeWinPath(''), '');
});

test('normalizeWinPath：相对路径与 UNC 保持语义', () => {
  assert.equal(normalizeWinPath('src/a.ts'), 'src\\a.ts');
  assert.equal(normalizeWinPath('\\\\server\\share\\dir\\'), '\\\\server\\share\\dir');
});

test('normalizeTaskId：兼容 "#1" 与 "1"', () => {
  assert.equal(normalizeTaskId('1'), '1');
  assert.equal(normalizeTaskId('#12'), '12');
  assert.equal(normalizeTaskId(' #7 '), '7');
});

test('normalizeTaskId：非法输入抛 ValidationError', () => {
  for (const bad of ['', '#', '0', '01', '-1', '1.5', 'abc', '##1', '#1a', '1 2', '1234567890123456']) {
    assert.throws(() => normalizeTaskId(bad), ValidationError, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test('resolveDataDir：Windows 默认 %LOCALAPPDATA%\\AgentHub', () => {
  assert.equal(
    resolveDataDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', 'C:\\Users\\u'),
    'C:\\Users\\u\\AppData\\Local\\AgentHub',
  );
  assert.equal(resolveDataDir({}, 'win32', 'C:\\Users\\u'), 'C:\\Users\\u\\AppData\\Local\\AgentHub');
});

test('resolveDataDir：macOS 与 Linux 默认', () => {
  assert.equal(resolveDataDir({}, 'darwin', '/Users/u'), '/Users/u/Library/Application Support/AgentHub');
  assert.equal(resolveDataDir({}, 'linux', '/home/u'), '/home/u/.local/share/agenthub');
  assert.equal(resolveDataDir({ XDG_DATA_HOME: '/data/xdg' }, 'linux', '/home/u'), '/data/xdg/agenthub');
  assert.equal(resolveDataDir({ XDG_DATA_HOME: 'relative' }, 'linux', '/home/u'), '/home/u/.local/share/agenthub');
});

test('resolveDataDir：AGENTHUB_DATA_DIR 覆写优先', () => {
  assert.equal(resolveDataDir({ AGENTHUB_DATA_DIR: 'E:\\ah-data\\' , LOCALAPPDATA: 'C:\\x' }, 'win32', 'C:\\Users\\u'), 'E:\\ah-data');
  assert.equal(resolveDataDir({ AGENTHUB_DATA_DIR: '/home/u/.local/share/ah' }, 'linux', '/home/u'), '/home/u/.local/share/ah');
});

test('resolveDataDir：覆写必须是绝对路径，且不得指向仓库 .local', () => {
  assert.throws(() => resolveDataDir({ AGENTHUB_DATA_DIR: 'data' }, 'win32', 'C:\\Users\\u'), ValidationError);
  assert.throws(
    () => resolveDataDir({ AGENTHUB_DATA_DIR: 'D:\\Develop\\Projects\\AgentHub\\.local\\data' }, 'win32', 'C:\\Users\\u'),
    ValidationError,
  );
  assert.throws(
    () => resolveDataDir({ AGENTHUB_DATA_DIR: 'D:\\Repo\\.LOCAL' }, 'win32', 'C:\\Users\\u'),
    ValidationError,
  );
  assert.throws(() => resolveDataDir({ AGENTHUB_DATA_DIR: '/srv/repo/.local/x' }, 'linux', '/home/u'), ValidationError);
  assert.throws(
    () => resolveDataDir({ AGENTHUB_DATA_DIR: 'C:\\Users\\u\\.local\\ah' }, 'win32', 'C:\\Users\\u'),
    ValidationError,
    'Windows 下家目录 .local 也不放行',
  );
});
