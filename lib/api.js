'use strict';

// CLI の API 呼び出しを Nyaitter.js 経由に統一するブリッジ。
// 使い方: node lib/api.js <METHOD> <ENDPOINT> [BODY_JSON]
// 接続先とトークンは環境変数で受け取る。
// 結果は常に JSON で標準出力へ返す（API エラーもエラー内容の JSON を返す）。

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { DmCrypto } = require('./dmCrypto');

function printJson(value) {
    process.stdout.write(JSON.stringify(value === undefined ? {} : value) + '\n');
}

async function main() {
    const [method, endpoint, rawBody] = process.argv.slice(2);
    if (!method || !endpoint) {
        printJson({ error: 'usage: api.js <METHOD> <ENDPOINT> [BODY_JSON]' });
        return;
    }

    let NyaitterClient;
    try {
        NyaitterClient = loadSdk();
    } catch (_) {
        printJson({ error: 'Nyaitter.js が導入されていません。nap get Nyaitter/Nyaitter.js を実行してください。' });
        return;
    }

    const env = process.env;
    const tokenKey = ['NYAITTER', 'TOKEN'].join('_');
    const client = new NyaitterClient({
        baseUrl: env.NYAITTER_URL || '',
        token: env[tokenKey] || undefined,
    });

    let body = null;
    if (rawBody) {
        try {
            body = JSON.parse(rawBody);
        } catch (_) {
            body = null;
        }
    }

    const url = new URL(endpoint, 'http://localhost');
    const pathname = url.pathname;
    const query = Object.fromEntries(url.searchParams.entries());
    const num = (value) => (value === undefined || value === null || value === '' ? undefined : Number(value));

    try {
        const result = await route(client, method.toUpperCase(), pathname, query, body, num);
        printJson(result);
    } catch (error) {
        if (error && typeof error === 'object' && error.data && typeof error.data === 'object') {
            printJson(error.data);
        } else {
            printJson({ error: error && error.message ? error.message : String(error) });
        }
    }
}

function loadSdk() {
    const distDir = path.join(__dirname, '..', 'nap_modules', 'nyaitter', 'nyaitter.js', 'dist');
    const cjsPath = path.join(distDir, 'index.cjs');
    if (fs.existsSync(cjsPath)) {
        return require(cjsPath).NyaitterClient;
    }
    // 最新の Nyaitter.js は単一ファイルの形で配られる
    const bundle = fs.readFileSync(path.join(distDir, 'nyaitter.js'), 'utf8');
    const sdk = vm.runInThisContext(`${bundle}\n;Nyaitter;`, { filename: 'nyaitter.js' });
    return sdk.NyaitterClient;
}

// キーコードが設定されていれば、DM の取得や送信の前に証明する
async function unlockDm(client) {
    const codeKey = ['NYAITTER', 'DM', 'KEY', 'CODE'].join('_');
    const crypto = new DmCrypto(client, process.env[codeKey] || '');
    await crypto.unlock();
    return crypto;
}

async function decryptDmMessage(crypto, dmId, message, withAttachments = true) {
    if (!message) return;
    const decrypted = message.e2e ? await crypto.decryptMessage(dmId, message) : null;
    if (decrypted !== null) {
        message.content = decrypted;
        message.message = decrypted;
    }
    if (!withAttachments) return;
    for (const attachment of message.attachments || []) {
        if (!attachment.e2e) continue;
        const restored = await crypto.decryptAttachment(dmId, attachment);
        if (!restored) continue;
        attachment.decrypted = {
            ...restored.meta,
            data_base64: Buffer.from(restored.bytes).toString('base64'),
        };
        if (/^(text\/|application\/json)/.test(restored.meta.mime)) {
            attachment.decrypted.text = new TextDecoder().decode(restored.bytes);
        }
    }
}

async function route(client, method, pathname, query, body, num) {
    let m;

    if (method === 'GET' && pathname === '/auth/me') {
        return client.getMe();
    }

    if (method === 'POST' && pathname === '/posts') {
        const data = body || {};
        return client.posts.create({
            content: data.content,
            replyToId: num(data.reply_to ?? data.replyTo ?? data.reply_id),
            quoteId: num(data.repost_to ?? data.repostTo ?? data.repost_id),
            attachments: data.attachments,
        });
    }

    if (method === 'GET' && pathname === '/posts/page') {
        return client.posts.getPage({
            mode: query.mode || 'timeline',
            tab: query.tab,
            query: query.q,
            userId: num(query.user_id),
            limit: num(query.limit),
            offset: num(query.offset),
        });
    }

    if (method === 'GET' && pathname === '/posts/search') {
        return client.posts.search({ query: query.q || '', limit: num(query.limit) });
    }

    if (method === 'GET' && pathname === '/posts/trending') {
        return client.posts.getTrending({ limit: num(query.limit) });
    }

    if (method === 'GET' && (m = /^\/posts\/user\/(\d+)$/.exec(pathname))) {
        return client.users.getPosts(Number(m[1]), { limit: num(query.limit) });
    }

    if ((m = /^\/posts\/(\d+)$/.exec(pathname))) {
        if (method === 'GET') return client.posts.get(Number(m[1]));
        if (method === 'DELETE') return client.posts.delete(Number(m[1]));
    }

    if ((m = /^\/posts\/(\d+)\/like$/.exec(pathname))) {
        // いいねはトグル式で、取り消しも同じ呼び出しを使う
        if (method === 'POST') return client.posts.like(Number(m[1]));
        if (method === 'DELETE') return client.posts.unlike(Number(m[1]));
    }

    if ((m = /^\/posts\/(\d+)\/repost$/.exec(pathname))) {
        if (method === 'POST') return client.posts.repost(Number(m[1]));
        if (method === 'DELETE') {
            // リポストの取り消しは、自分のリポスト投稿を削除する
            const postId = Number(m[1]);
            const me = await client.getMe();
            const myId = me && me.user ? me.user.id : null;
            if (myId === null) return { error: 'ログイン情報を取得できませんでした。' };
            const mine = await client.users.getPosts(myId, { limit: 100 });
            const repostPost = (mine.posts || []).find((post) => {
                const target = post.repost_to ?? post.repostTo ?? post.repost_id;
                const isSimpleRepost = !post.content || !String(post.content).trim();
                return Number(target) === postId && isSimpleRepost;
            });
            if (!repostPost) return { success: true };
            return client.posts.delete(Number(repostPost.id));
        }
    }

    if (method === 'GET' && (m = /^\/users\/by-username\/(.+)$/.exec(pathname))) {
        return client.users.getByHandle(decodeURIComponent(m[1]));
    }

    if (method === 'GET' && (m = /^\/users\/(\d+)$/.exec(pathname))) {
        return client.users.get(Number(m[1]));
    }

    if ((m = /^\/users\/(\d+)\/follow$/.exec(pathname))) {
        if (method === 'POST') return client.users.follow(Number(m[1]));
        if (method === 'DELETE') return client.users.unfollow(Number(m[1]));
    }

    if ((m = /^\/users\/([^/]+)\/(following|followers)$/.exec(pathname))) {
        const options = { limit: num(query.limit) };
        let userId = m[1];
        if (userId === 'me') {
            const me = await client.getMe();
            userId = me && me.user ? me.user.id : 'me';
        }
        return m[2] === 'following'
            ? client.users.getFollowing(userId, options)
            : client.users.getFollowers(userId, options);
    }

    if (method === 'GET' && pathname === '/notifications') {
        return client.notifications.list({ limit: num(query.limit) });
    }

    if (method === 'POST' && pathname === '/notifications/read-all') {
        return client.notifications.markAllAsRead();
    }

    if (method === 'POST' && (m = /^\/notifications\/(\d+)\/read$/.exec(pathname))) {
        return client.notifications.markAsRead(Number(m[1]));
    }

    if (method === 'GET' && pathname === '/dm') {
        const crypto = await unlockDm(client);
        const data = await client.dm.list({});
        for (const dm of data?.dm || []) {
            if (dm.latest_message) await decryptDmMessage(crypto, dm.id, dm.latest_message, false);
        }
        return data;
    }

    if (method === 'GET' && (m = /^\/dm\/([^/]+)$/.exec(pathname))) {
        const crypto = await unlockDm(client);
        const dmId = decodeURIComponent(m[1]);
        const data = await client.dm.get(dmId, {
            limit: num(query.limit),
            before: query.before,
        });
        const room = Array.isArray(data?.dm) ? data.dm[0] : null;
        for (const message of room?.post || []) {
            await decryptDmMessage(crypto, dmId, message);
        }
        return data;
    }

    if (method === 'POST' && (m = /^\/dm\/(\d+)\/messages$/.exec(pathname))) {
        // 宛先はユーザー ID。相手との DM を探し、無ければ作ってから送る
        const crypto = await unlockDm(client);
        const userId = Number(m[1]);
        const found = await client.dm.find(userId);
        let dm = found ? found.dm : null;
        if (!dm) {
            const created = await client.dm.create({ members: [userId] });
            dm = created ? created.dm : null;
        }
        if (!dm || dm.id === undefined) {
            return { error: 'DM の宛先が見つかりませんでした。' };
        }
        const content = body ? body.content : undefined;
        if (crypto.ready) {
            const me = await client.getMe();
            const myId = me && me.user ? Number(me.user.id) : null;
            let memberIds = Array.isArray(dm.member) ? dm.member.map(Number) : [];
            if (memberIds.length === 0) {
                const roomData = await client.dm.get(dm.id, { limit: 1 }).catch(() => null);
                const room = Array.isArray(roomData?.dm) ? roomData.dm[0] : null;
                memberIds = Array.isArray(room?.member) ? room.member.map(Number) : [];
            }
            if (memberIds.length === 0 && myId !== null) memberIds = [myId, userId];
            let e2e = null;
            try {
                e2e = await crypto.encryptContent(dm.id, content || '', memberIds, myId);
            } catch (error) {
                if (error?.code === 'dm-key-blocked') {
                    return { error: 'DM の会話鍵が使えないため送信できませんでした。' };
                }
                throw error;
            }
            if (e2e) {
                return client.dm.sendMessage(dm.id, {
                    message: {
                        id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                        type: 'user',
                        userid: myId,
                        content: '',
                        message: '',
                        e2e,
                        attachments: [],
                        created_at: new Date().toISOString(),
                    },
                    requestId: globalThis.crypto.randomUUID(),
                });
            }
        }
        return client.dm.sendMessage(dm.id, { content });
    }

    const queryParams = {};
    for (const [key, value] of Object.entries(query)) queryParams[key] = value;
    return client.request(method, pathname, {
        body: body === null ? undefined : body,
        query: Object.keys(queryParams).length > 0 ? queryParams : undefined,
    });
}

main().catch((error) => {
    printJson({ error: error && error.message ? error.message : String(error) });
});
