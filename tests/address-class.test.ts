import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { classifyAddress, ipv6Groups } from '../address-class.js';

const VECTORS: Array<[string, string]> = [
    ['8.8.8.8', 'public'], ['1.1.1.1', 'public'], ['172.32.0.1', 'public'], ['10.1.2.3', 'private'], ['127.0.0.1', 'private'], ['100.64.0.1', 'private'],
    ['169.254.169.254', 'linklocal'], ['2606:4700::1111', 'public'], ['::1', 'private'], ['::', 'private'], ['fd00::1', 'private'], ['ff02::1', 'private'], ['fe80::1', 'linklocal'],
    ['::ffff:10.0.0.1', 'private'], ['::ffff:7f00:1', 'private'], ['::ffff:169.254.169.254', 'linklocal'], ['0:0:0:0:0:ffff:a9fe:a9fe', 'linklocal'],
    ['64:ff9b::7f00:1', 'private'], ['64:ff9b::169.254.169.254', 'linklocal'], ['64:ff9b::a9fe:a9fe', 'linklocal'],
    ['64:ff9b::808:808', 'public'], ['64:ff9b:1::a00:1', 'private'], ['::ffff:0:a9fe:a9fe', 'linklocal'], ['::ffff:0:7f00:1', 'private'], ['2002:a9fe:a9fe::1', 'linklocal'],
    ['2002:7f00:1::', 'private'], ['2002:808:808::1', 'public'], ['::7f00:1', 'private'], ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'private'], ['not an address', 'private'],
];

describe('address classification', () => {
    it.each(VECTORS)('%s is %s', (a, want) => { expect(classifyAddress(a)).toBe(want); });
    it('reads any spelling of an IPv6 address', () => {
        expect(ipv6Groups('::ffff:127.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
        expect(ipv6Groups('1:2:3:4:5:6:7:8')).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(ipv6Groups('1::2::3')).toBeNull();
    });
    it('the Worker copy agrees with the app on every vector', () => {
        const src = readFileSync('cf-worker/worker.js', 'utf8');
        const body = src.slice(src.indexOf('// BEGIN address-class'), src.indexOf('// END address-class'));
        const workerClassify = new Function(`${body}\nreturn _classifyAddress;`)();
        for (const [a] of VECTORS) expect(workerClassify(a), a).toBe(classifyAddress(a));
    });
});
