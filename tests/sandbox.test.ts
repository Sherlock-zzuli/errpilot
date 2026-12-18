import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { assessRisk } from '../src/tools/sandbox.js';

const CHINESE = /[\u4e00-\u9fff]/;

const HIGH_RISK_COMMANDS: Array<[label: string, command: string]> = [
  ['fork bomb (classic)', ':(){ :|:& };:'],
  ['fork bomb (named)', 'bomb(){ bomb|bomb& }; bomb'],
  ['rm root', 'rm -rf /'],
  ['rm home', 'rm -rf ~'],
  ['rm wildcard', 'rm -rf *'],
  ['sudo rm /etc', 'sudo rm -rf /etc'],
  ['rm with --no-preserve-root', 'rm -rf --no-preserve-root /'],
  ['rm Windows directory', 'rm -rf C:\\Windows'],
  ['mkfs', 'mkfs.ext4 /dev/sda1'],
  ['dd if=', 'dd if=/dev/zero of=/dev/sda'],
  ['Windows format', 'format C:'],
  ['Remove-Item -Recurse -Force C:\\', 'Remove-Item -Recurse -Force C:\\'],
  ['chmod -R 777 /', 'chmod -R 777 /'],
  ['overwrite /etc file', 'echo test > /etc/passwd'],
  ['write raw disk device', 'echo test > /dev/sda'],
  ['copy into /etc', 'cp evil /etc/hosts'],
  ['shutdown', 'shutdown -h now'],
];

const MEDIUM_RISK_COMMANDS: Array<[label: string, command: string]> = [
  ['rm file', 'rm file.txt'],
  ['rm directory', 'rm -rf build'],
  ['rm node_modules', 'rm -rf node_modules'],
  ['del file', 'del foo.txt'],
  ['rmdir', 'rmdir build'],
  ['Remove-Item file', 'Remove-Item foo.log'],
  ['npm install', 'npm install'],
  ['npm install package', 'npm install axios'],
  ['pnpm add', 'pnpm add lodash'],
  ['pip install', 'pip install requests'],
  ['npm uninstall', 'npm uninstall lodash'],
  ['git reset --hard', 'git reset --hard HEAD~1'],
  ['git push --force', 'git push --force'],
  ['git push -f', 'git push -f origin main'],
  ['git clean -fd', 'git clean -fd'],
  ['sudo', 'sudo apt update'],
  ['chmod +x', 'chmod +x script.sh'],
  ['chown', 'chown user file.txt'],
];

const LOW_RISK_COMMANDS: Array<[label: string, command: string]> = [
  ['npm run build', 'npm run build'],
  ['npm test', 'npm test'],
  ['tsc --noEmit', 'npx tsc --noEmit'],
  ['ls', 'ls -la'],
  ['cat', 'cat package.json'],
  ['git status', 'git status'],
  ['git push without force', 'git push origin main'],
  ['git log', 'git log --oneline -5'],
  ['node script', 'node index.js'],
  ['go build', 'go build ./...'],
  ['empty command', ''],
];

describe('assessRisk – high risk', () => {
  for (const [label, command] of HIGH_RISK_COMMANDS) {
    test(`flags ${label} as high with a Chinese warning`, () => {
      const result = assessRisk(command);
      assert.equal(result.riskLevel, 'high');
      assert.equal(typeof result.warning, 'string');
      assert.ok(result.warning && result.warning.length > 0, 'warning must not be empty');
      assert.ok(CHINESE.test(result.warning), 'warning must be Chinese');
    });
  }
});

describe('assessRisk – medium risk', () => {
  for (const [label, command] of MEDIUM_RISK_COMMANDS) {
    test(`flags ${label} as medium`, () => {
      const result = assessRisk(command);
      assert.equal(result.riskLevel, 'medium');
      assert.equal(result.warning, undefined);
    });
  }
});

describe('assessRisk – low risk', () => {
  for (const [label, command] of LOW_RISK_COMMANDS) {
    test(`treats ${label} as low`, () => {
      const result = assessRisk(command);
      assert.equal(result.riskLevel, 'low');
      assert.equal(result.warning, undefined);
    });
  }
});

describe('assessRisk – false-positive exclusions', () => {
  test('redirecting to /dev/null stays low', () => {
    assert.equal(assessRisk('echo hi > /dev/null').riskLevel, 'low');
    assert.equal(assessRisk('node script.js 2>/dev/null').riskLevel, 'low');
  });

  test('copying to /dev/null stays low', () => {
    assert.equal(assessRisk('cp data.txt /dev/null').riskLevel, 'low');
  });

  test('deleting a project subdirectory under /home is medium, not high', () => {
    assert.equal(assessRisk('rm -rf /home/user/proj/dist').riskLevel, 'medium');
  });

  test('deleting a folder inside the home directory is medium, not high', () => {
    assert.equal(assessRisk('rm -rf ~/project/tmp').riskLevel, 'medium');
  });

  test('recursive chmod on a relative project directory is medium, not high', () => {
    assert.equal(assessRisk('chmod -R 777 ./dist').riskLevel, 'medium');
  });

  test('non-forced git clean is low', () => {
    assert.equal(assessRisk('git clean -n').riskLevel, 'low');
  });

  test('git push with --force-with-lease is medium, not low or high', () => {
    assert.equal(assessRisk('git push origin main --force-with-lease').riskLevel, 'medium');
  });
});
