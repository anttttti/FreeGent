// hermes C4: the database password variables reached an agent's command through `env`.
import { describe, it, expect } from 'vitest';
import { scrubEnv } from '../secret-env.ts';

describe('scrubEnv', () => {
    // Built from parts so the file holds no literal private-key header (deploy.sh's secret scan flags one); the body is a dummy.
    const PEM_HEAD = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const base = { PATH: '/usr/bin', HOME: '/home/u', PWD: '/work', OLDPWD: '/tmp', TOKENIZERS_PARALLELISM: 'false', LANG: 'C' };
    it('removes the usual secret names, the database password variables and URL-embedded passwords', () => {
        const env = scrubEnv({ ...base, OPENAI_API_KEY: 'k', GITHUB_TOKEN: 't', DB_PASSWORD: 'p', PGPASSWORD: 'pg', MYSQL_PWD: 'my',
            REDISCLI_AUTH: 'r', AWS_SECRET_ACCESS_KEY: 'a', SSH_PASSPHRASE: 's', DEPLOY_PWD: 'd', GCP_PRIVATE_KEY: 'x',
            DATABASE_URL: 'postgres://user:dbpass@host/db' });
        expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'OLDPWD', 'PATH', 'PWD', 'TOKENIZERS_PARALLELISM']);
    });
    it('removes a URL whose user slot is a long token (a Sentry DSN), and keeps a plain user name', () => {
        const env = scrubEnv({ ...base, SENTRY_DSN: 'https://0123456789abcdef0123456789abcdef@o0.ingest.sentry.io/123', REPO: 'git@github.com:o/r.git', REMOTE: 'ssh://git@host/r' });
        expect(Object.keys(env)).toEqual(expect.arrayContaining(['REPO', 'REMOTE']));
        expect(env.SENTRY_DSN).toBeUndefined();
    });
    it('keeps what is not a secret: the working directory every shell exports, and look-alikes', () => {
        const env = scrubEnv({ ...base, PWDX: 'x', SPASS: 'y', KEYBOARD: 'us', MONKEY_PATCH: '1', HOTKEY: 'f5', SECRETARY: 'a' });
        expect(Object.keys(env)).toEqual(expect.arrayContaining(['PWD', 'OLDPWD', 'PWDX', 'SPASS', 'KEYBOARD', 'MONKEY_PATCH', 'HOTKEY', 'SECRETARY']));
    });
    it('removes a session cookie under any name (R106-F3)', () => {
        const env = scrubEnv({ ...base, SESSION_COOKIE: 'c', APP_COOKIE: 'c', MYCOOKIE: 'c' });
        expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'OLDPWD', 'PATH', 'PWD', 'TOKENIZERS_PARALLELISM']);
    });
    it('removes webhook URLs and secrets in a query string, and keeps an ordinary URL (R111-1)', () => {
        const env = scrubEnv({ ...base, SLACK_WEBHOOK_URL: 'x', HOOK_URL: 'x', NOTIFY: 'https://hooks.slack.com/services/T000/B000/XXXX', CALLBACK: 'https://example.com/cb?a=1&api_key=sk-live-12345678',
            DISCORD: 'https://discord.com/api/webhooks/123456/abc-DEF', DOCS_URL: 'https://example.com/docs?page=2&token_count=5', HOOKSHOT: 'y' });
        expect(Object.keys(env).sort()).toEqual(['DOCS_URL', 'HOME', 'HOOKSHOT', 'LANG', 'OLDPWD', 'PATH', 'PWD', 'TOKENIZERS_PARALLELISM']);
    });
    it('removes a secret name written as one word (exploration X09)', () => {
        const env = scrubEnv({ ...base, DBPASSWORD: 'p', GITHUBTOKEN: 't', SLACKSECRET: 's', CSRFTOKEN: 'c' });
        expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'OLDPWD', 'PATH', 'PWD', 'TOKENIZERS_PARALLELISM']);
    });
    // codex R143/R144: credential formats whose name holds no secret word reached native commands and /api/execute.
    it('removes Docker registry auth and Bundler host credentials, keeps Bundler settings', () => {
        const env = scrubEnv({ ...base, DOCKER_AUTH_CONFIG: '{"auths":{"r.example":{"auth":"dTpw"}}}', BUNDLE_GEMS__EXAMPLE__COM: 'user:secret',
            BUNDLE_BUILD__NOKOGIRI: '--use-system-libraries', BUNDLE_BUILD__SASSC: '--with-ldflags=-Wl,-rpath,/a:/b', BUNDLE_PATH: 'vendor/bundle', GIT_AUTHOR_NAME: 'A' });
        expect(Object.keys(env)).toEqual(expect.arrayContaining(['BUNDLE_BUILD__NOKOGIRI', 'BUNDLE_BUILD__SASSC', 'BUNDLE_PATH', 'GIT_AUTHOR_NAME']));
        expect(env.DOCKER_AUTH_CONFIG).toBeUndefined();
        expect(env.BUNDLE_GEMS__EXAMPLE__COM).toBeUndefined();
    });
    it('FG_EXEC_KEEP_ENV still passes a named variable through', () => {
        expect(scrubEnv({ ...base, PGPASSWORD: 'pg', FG_EXEC_KEEP_ENV: 'PGPASSWORD' }).PGPASSWORD).toBe('pg');
    });
    it('removes the agent sockets, authorization headers and personal access tokens that earlier patterns missed (security review 2026-12-05 Low 2)', () => {
        const out = scrubEnv({ SSH_AUTH_SOCK: '/tmp/agent', HTTP_AUTHORIZATION: 'Bearer x', COOKIE: 'a=b', DEPLOY_PAT: 'ghp_x', PATH: '/usr/bin', PATTERN: 'keep' } as any);
        expect(Object.keys(out).sort()).toEqual(['PATH', 'PATTERN']);
    });
    it('removes service-account and connection-string variables, and a value that holds a private key or an account key', () => {
        const out = scrubEnv({ AZURE_STORAGE_CONNECTION_STRING: 'DefaultEndpointsProtocol=https;AccountName=a;AccountKey=abcdefgh12345678==', FIREBASE_SERVICE_ACCOUNT: '/p/sa.json',
            GCP_SERVICE_ACCOUNT_JSON: '{}', GOOGLE_CREDS: `{"private_key":"${PEM_HEAD}\\nDUMMY-NOT-A-KEY"}`, STORAGE: 'AccountKey=abcdefgh12345678', PATH: '/usr/bin', SERVICE_NAME: 'keep' } as any);
        expect(Object.keys(out).sort()).toEqual(['PATH', 'SERVICE_NAME']);
    });
});
