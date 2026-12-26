'use strict';

// DM のキーコード証明と暗号化メッセージの復号・暗号化。
// 手順と詰め方は公式クライアントの dmCrypto.js に合わせる。

const subtle = globalThis.crypto && globalThis.crypto.subtle;

function bytesToBase64url(bytes) {
    return Buffer.from(bytes).toString('base64url');
}

function base64urlToBytes(value) {
    return new Uint8Array(Buffer.from(String(value), 'base64url'));
}

function blockedError(message) {
    const error = new Error(message);
    error.code = 'dm-key-blocked';
    return error;
}

// AES-GCM の詰め方は iv の後ろに暗号文を置く形で統一する。
async function sealParts(key, plaintext) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
    return { iv, cipher };
}

async function seal(key, plaintext) {
    const { iv, cipher } = await sealParts(key, plaintext);
    const bytes = new Uint8Array(iv.length + cipher.length);
    bytes.set(iv, 0);
    bytes.set(cipher, iv.length);
    return bytes;
}

async function openParts(key, iv, cipher) {
    return subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
}

async function open(key, bytes) {
    return openParts(key, bytes.slice(0, 12), bytes.slice(12));
}

async function deriveCodeKeys(code, saltBytes, kdfParams) {
    if (kdfParams?.algorithm !== 'PBKDF2-HMAC-SHA256'
        || !Number.isInteger(kdfParams.iterations)) {
        throw new Error('unsupported key derivation');
    }
    const baseKey = await subtle.importKey(
        'raw',
        new TextEncoder().encode(code),
        'PBKDF2',
        false,
        ['deriveBits'],
    );
    const bits = new Uint8Array(await subtle.deriveBits(
        { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: kdfParams.iterations },
        baseKey,
        512,
    ));
    const wrapKey = await subtle.importKey(
        'raw',
        bits.slice(0, 32),
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
    );
    const proofKey = await subtle.importKey(
        'raw',
        bits.slice(32),
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
    );
    return { wrapKey, proofKey };
}

async function importPublicKey(base64url) {
    return subtle.importKey(
        'spki',
        base64urlToBytes(base64url),
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        [],
    );
}

async function encryptChallengeAnswer(proofKey, answer) {
    return bytesToBase64url(await seal(proofKey, base64urlToBytes(answer)));
}

async function unwrapIdentityKey(material, code, derivedWrapKey = null) {
    const wrapKey = derivedWrapKey || (await deriveCodeKeys(
        code,
        base64urlToBytes(material.salt),
        material.kdf_params,
    )).wrapKey;
    const pkcs8 = await open(wrapKey, base64urlToBytes(material.wrapped_private_key));
    return subtle.importKey(
        'pkcs8',
        pkcs8,
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveKey', 'deriveBits'],
    );
}

class DmCrypto {
    constructor(client, code) {
        this.client = client;
        this.code = code || '';
        this.identity = null;
        this.conversationKeys = new Map();
    }

    get ready() {
        return Boolean(this.identity);
    }

    // キーコード未設定なら何もしない。設定済みで証明できない場合は例外にする。
    async unlock() {
        if (!this.code || this.identity) return this.ready;
        if (!subtle) throw new Error('この環境では DM の復号ができません。');
        if (typeof this.client.dm.getKeyMaterial !== 'function') {
            throw new Error('Nyaitter.js が古いため DM のキーコード証明ができません。同梱の vendor/nyaitter.js を更新してください。');
        }
        const material = await this.client.dm.getKeyMaterial();
        if (!material?.configured) return false;
        if (material.proved && material.wrapped_private_key) {
            try {
                const privateKey = await unwrapIdentityKey(material, this.code);
                this.identity = { privateKey, publicKey: material.public_key };
                return true;
            } catch (_) {
                // 証明し直して取り直す
            }
        }
        await this.proveWithCode();
        return true;
    }

    async proveWithCode() {
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const rotated = (error) => error?.data?.code === 'challenge-rotated' && attempt < 3;
            let challenge;
            try {
                challenge = await this.client.dm.getKeyChallenge();
            } catch (error) {
                if (rotated(error)) {
                    await new Promise((resolve) => { setTimeout(resolve, 400); });
                    continue;
                }
                throw error;
            }
            const { wrapKey, proofKey } = await deriveCodeKeys(
                this.code,
                base64urlToBytes(challenge.salt),
                challenge.kdf_params,
            );
            let answer;
            try {
                const plain = await open(proofKey, base64urlToBytes(challenge.challenge));
                answer = bytesToBase64url(new Uint8Array(plain));
            } catch (_) {
                // 開けない場合は不正な正解を送り、失敗として数えてもらう
                answer = bytesToBase64url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
            }
            let proved;
            try {
                proved = await this.client.dm.proveKey(answer);
            } catch (error) {
                if (rotated(error)) continue;
                throw error;
            }
            // 新しい正解を包んで差し替える
            const nextChallenge = await encryptChallengeAnswer(proofKey, proved.answer);
            await this.client.dm.rotateKeyChallenge(nextChallenge);
            const material = await this.client.dm.getKeyMaterial();
            const sameDerivation = material.salt === challenge.salt
                && material.kdf_params?.algorithm === challenge.kdf_params?.algorithm
                && material.kdf_params?.iterations === challenge.kdf_params?.iterations;
            const privateKey = await unwrapIdentityKey(
                material,
                this.code,
                sameDerivation ? wrapKey : null,
            );
            this.identity = { privateKey, publicKey: material.public_key };
            return;
        }
        throw new Error('DM のキーコード証明が完了しませんでした。');
    }

    // 取得の失敗は未設定と区別する。失敗を未設定として扱うと平文へ倒れてしまう
    async fetchPublicKeys(memberIds) {
        const result = new Map();
        let data;
        try {
            data = await this.client.dm.getKeys(memberIds);
        } catch (_) {
            throw blockedError('public keys are not available');
        }
        for (const userId of memberIds) {
            const value = data?.keys?.[String(userId)];
            if (!value) {
                result.set(Number(userId), null);
                continue;
            }
            const key = await importPublicKey(value).catch(() => null);
            if (!key) throw blockedError('public keys are not available');
            result.set(Number(userId), { key, raw: value });
        }
        return result;
    }

    async deriveWrapKey(peerPublicKey) {
        return subtle.deriveKey(
            { name: 'ECDH', public: peerPublicKey },
            this.identity.privateKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt'],
        );
    }

    async wrapConversationKey(rawKey, memberIds, publicKeys) {
        const entries = [];
        for (const userId of memberIds) {
            const peer = publicKeys.get(Number(userId));
            if (!peer) continue;
            const wrapKey = await this.deriveWrapKey(peer.key);
            entries.push({
                user_id: Number(userId),
                wrapped_key: bytesToBase64url(await seal(wrapKey, rawKey)),
                wrapper_public_key: this.identity.publicKey,
                recipient_public_key: peer.raw,
            });
        }
        return entries;
    }

    async unwrapConversationKey(entry) {
        const wrapperPublicKey = await importPublicKey(entry.wrapper_public_key);
        const wrapKey = await this.deriveWrapKey(wrapperPublicKey);
        return open(wrapKey, base64urlToBytes(entry.wrapped_key));
    }

    async importConversationKey(rawKey) {
        return subtle.importKey(
            'raw',
            rawKey,
            { name: 'AES-GCM', length: 256 },
            true,
            ['encrypt', 'decrypt'],
        );
    }

    async rotateConversationKey(dmId, version, members, publicKeys) {
        const rawKey = globalThis.crypto.getRandomValues(new Uint8Array(32));
        const entries = await this.wrapConversationKey(rawKey, members, publicKeys);
        await this.client.dm.setConversationKeys(dmId, { version, entries });
    }

    // 加入したメンバーへ、過去の版も含めて包んで渡す。
    // 鍵をリセットしたメンバーへは過去の版を渡さない。
    async backfillConversationKeys(dmId, state, versions, currentVersion, members, publicKeys, currentUserId) {
        const resetUserIds = new Set();
        for (const versionEntry of versions) {
            for (const member of versionEntry.members || []) {
                const userId = Number(member.user_id);
                if (members.includes(userId)
                    && member.recipient_public_key !== publicKeys.get(userId)?.raw) {
                    resetUserIds.add(userId);
                }
            }
        }
        let backfilled = false;
        for (const versionEntry of versions) {
            const have = new Set((versionEntry.members || []).map((member) => Number(member.user_id)));
            const missing = members.filter(
                (userId) => !have.has(userId) && !resetUserIds.has(userId),
            );
            if (missing.length === 0) continue;
            if (!have.has(Number(currentUserId))) continue;
            const mine = versionEntry.version === currentVersion
                ? state.mine
                : await this.client.dm.getConversationKey(dmId, versionEntry.version).catch(() => null);
            if (!mine) continue;
            const rawKey = await this.unwrapConversationKey(mine).catch(() => null);
            if (!rawKey) continue;
            const entries = await this.wrapConversationKey(
                new Uint8Array(rawKey),
                missing,
                publicKeys,
            );
            if (entries.length === 0) continue;
            await this.client.dm.setConversationKeys(dmId, { version: versionEntry.version, entries });
            backfilled = true;
        }
        return backfilled;
    }

    // 会話鍵を用意する。暗号化できない場合は null、自分の分が無くて送れない場合は { blocked: true }
    async ensureConversationKey(dmId, memberIds, currentUserId) {
        if (!this.identity) return null;
        const members = [...new Set(memberIds.map(Number))];
        const publicKeys = await this.fetchPublicKeys(members);
        if (members.some((userId) => !publicKeys.get(userId))) return null;

        for (let attempt = 0; attempt < 4; attempt += 1) {
            const state = await this.client.dm.getConversationKeys(dmId);
            const currentVersion = Number(state?.current_version || 0);
            const versions = Array.isArray(state?.versions) ? state.versions : [];

            if (currentVersion === 0) {
                await this.rotateConversationKey(dmId, 1, members, publicKeys);
                continue;
            }

            const current = versions.find((entry) => entry.version === currentVersion);
            const currentMembers = current?.members || [];
            const departed = currentMembers.some(
                (member) => !members.includes(Number(member.user_id)),
            );
            // 鍵をリセットしたメンバー向けの分は古い公開鍵宛てになる。回転して新しい分を渡す
            const stale = currentMembers.some((member) => {
                const userId = Number(member.user_id);
                return members.includes(userId)
                    && member.recipient_public_key !== publicKeys.get(userId)?.raw;
            });
            if (departed || stale) {
                await this.rotateConversationKey(dmId, currentVersion + 1, members, publicKeys);
                continue;
            }

            const backfilled = await this.backfillConversationKeys(
                dmId, state, versions, currentVersion, members, publicKeys, currentUserId,
            );
            if (backfilled) continue;

            if (!state.mine) return { blocked: true };
            const cacheKey = `${dmId}:${currentVersion}`;
            let key = this.conversationKeys.get(cacheKey);
            if (!key) {
                const rawKey = await this.unwrapConversationKey(state.mine).catch(() => null);
                if (!rawKey) return { blocked: true };
                key = await this.importConversationKey(rawKey);
                this.conversationKeys.set(cacheKey, key);
            }
            return { version: currentVersion, key };
        }
        return { blocked: true };
    }

    async encryptContent(dmId, plaintext, memberIds, currentUserId) {
        const conversationKey = await this.ensureConversationKey(dmId, memberIds, currentUserId);
        if (!conversationKey) return null;
        if (conversationKey.blocked) throw blockedError('conversation key is not available');
        const { iv, cipher } = await sealParts(
            conversationKey.key,
            new TextEncoder().encode(plaintext),
        );
        return {
            v: 2,
            kv: conversationKey.version,
            iv: bytesToBase64url(iv),
            data: bytesToBase64url(cipher),
        };
    }

    async conversationKeyByVersion(dmId, version) {
        if (!this.identity || dmId == null) return null;
        const cacheKey = `${dmId}:${version}`;
        const cached = this.conversationKeys.get(cacheKey);
        if (cached) return cached;
        const entry = await this.client.dm.getConversationKey(dmId, version);
        const rawKey = await this.unwrapConversationKey(entry);
        const key = await this.importConversationKey(rawKey);
        this.conversationKeys.set(cacheKey, key);
        return key;
    }

    async decryptMessage(dmId, message) {
        const e2e = message?.e2e;
        if (!e2e || typeof e2e !== 'object' || e2e.v !== 2) return null;
        if (!this.identity || dmId == null) return null;
        try {
            const key = await this.conversationKeyByVersion(dmId, e2e.kv);
            if (!key) return null;
            const plaintext = await openParts(
                key,
                base64urlToBytes(e2e.iv),
                base64urlToBytes(e2e.data),
            );
            return new TextDecoder().decode(plaintext);
        } catch (_) {
            return null;
        }
    }

    // 暗号化添付 (.nye) を開き、ファイル名と内容を返す。開けない場合は null。
    async decryptAttachment(dmId, attachment) {
        if (!attachment?.id || !attachment.e2e || !this.identity) return null;
        try {
            const bytes = await this.fetchAttachmentBytes(attachment.id);
            if (!bytes) return null;
            const header = parseNyeHeader(bytes);
            if (!header || header.kv !== attachment.e2e.kv) return null;
            if (bytes.length < header.contentStart + 16) return null;
            const conversationKey = await this.conversationKeyByVersion(dmId, header.kv);
            if (!conversationKey) return null;
            const metaPlain = await openParts(conversationKey, header.metaIv, header.metaCipher);
            const meta = sanitizeAttachmentMeta(JSON.parse(new TextDecoder().decode(metaPlain)));
            if (!meta) return null;
            const rawFileKey = await open(
                conversationKey,
                bytes.slice(header.metaEnd, header.metaEnd + 60),
            );
            const fileKey = await subtle.importKey(
                'raw',
                rawFileKey,
                { name: 'AES-GCM', length: 256 },
                false,
                ['decrypt'],
            );
            const plain = await open(fileKey, bytes.slice(header.metaEnd + 60));
            return { meta, bytes: new Uint8Array(plain) };
        } catch (_) {
            return null;
        }
    }

    async fetchAttachmentBytes(attachmentId) {
        const attempts = [
            () => this.client.requestResponse('GET', '/uploads/download', {
                query: { file_id: String(attachmentId) },
            }),
            () => this.client.requestResponse(
                'GET',
                `/uploads/${String(attachmentId).split('/').filter(Boolean).map(encodeURIComponent).join('/')}`,
            ),
        ];
        for (const attempt of attempts) {
            try {
                const response = await attempt();
                if (!response.ok) continue;
                return new Uint8Array(await response.arrayBuffer());
            } catch (_) {}
        }
        return null;
    }
}

const NYE_VERSION = 1;

function parseNyeHeader(bytes) {
    if (bytes.length < 24) return null;
    if (new TextDecoder().decode(bytes.slice(0, 3)) !== 'NYE') return null;
    if (bytes[3] !== NYE_VERSION) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const kv = view.getUint32(4);
    const metaLen = view.getUint32(20);
    if (!Number.isInteger(kv) || kv < 1 || metaLen < 17 || metaLen > 65536) return null;
    const metaEnd = 24 + metaLen;
    return {
        kv,
        metaIv: bytes.slice(8, 20),
        metaCipher: bytes.slice(24, metaEnd),
        metaEnd,
        contentStart: metaEnd + 72,
    };
}

function attachmentKind(mime) {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'audio';
    return 'file';
}

function sanitizeAttachmentMeta(meta) {
    if (!meta || typeof meta !== 'object') return null;
    const mime = typeof meta.mime === 'string' ? meta.mime.slice(0, 128) : 'application/octet-stream';
    return {
        name: String(meta.name || 'file').slice(0, 255),
        mime,
        size: Number.isFinite(meta.size) ? meta.size : 0,
        kind: ['image', 'video', 'audio', 'file'].includes(meta.kind) ? meta.kind : attachmentKind(mime),
        ...(Number.isInteger(meta.width) && meta.width > 0 ? { width: meta.width } : {}),
        ...(Number.isInteger(meta.height) && meta.height > 0 ? { height: meta.height } : {}),
    };
}

module.exports = { DmCrypto, bytesToBase64url, base64urlToBytes, parseNyeHeader };
