import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactSecrets } from '../src/accounts/ai-redact.ts';

const leaks = (text: string, secrets: string[]) => secrets.filter((secret) => redactSecrets(text).text.includes(secret));

test('私钥块整段打码，包括没有结尾的截断块', () => {
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nAAAA\n-----END OPENSSH PRIVATE KEY-----';
  const { text, count } = redactSecrets(`cat id_ed25519\n${pem}\n$ `);
  assert.equal(text, 'cat id_ed25519\n[已打码：私钥]\n$ ');
  assert.equal(count, 1);
  assert.deepEqual(leaks('-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA', ['MIIEpAIBAAKCAQEA']), []);
});

test('常见令牌前缀都会被遮住', () => {
  const secrets = [
    'sk-proj-abcdefghijklmnopqrstuvwx', 'sk-ant-api03-abcdefghijklmnopqrstu',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
    'glpat-abcdefghijklmnopqrst', 'xoxb-1234567890-abcdef', 'AKIAIOSFODNN7EXAMPLE',
    'AIzaSyA-abcdefghijklmnopqrstuvwxyz01234', 'sk_live_abcdefghijklmnop',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  ];
  assert.deepEqual(leaks(secrets.join('\n'), secrets), []);
});

test('键值对、Authorization 头、URL 账号和命令行口令只遮值', () => {
  const input = [
    'DB_PASSWORD=hunter2hunter2',
    '"api_key": "abcd1234efgh"',
    'client_secret: s3cr3tvalue',
    'Authorization: Bearer abc.def.ghi-jkl-mno-pqr',
    'postgres://admin:P%40ssw0rd@db.internal:5432/app',
    'mysql -u root -pS3cretPass',
    'curl --token tok_1234567',
  ].join('\n');
  const { text } = redactSecrets(input);
  for (const secret of ['hunter2hunter2', 'abcd1234efgh', 's3cr3tvalue', 'abc.def.ghi-jkl-mno-pqr', 'P%40ssw0rd', 'S3cretPass', 'tok_1234567']) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.match(text, /DB_PASSWORD=\[已打码\]/);
  assert.match(text, /Authorization: Bearer \[已打码\]/);
  assert.match(text, /postgres:\/\/\[已打码\]@db\.internal/);
});

test('普通运维输出保持原样', () => {
  const plain = 'Filesystem  Size  Used Avail Use% Mounted on\n/dev/sda1   50G   20G   28G  42% /\nnginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nPasswordAuthentication no';
  assert.deepEqual(redactSecrets(plain), { text: plain, count: 0 });
});
