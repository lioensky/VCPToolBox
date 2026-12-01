'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { canonicalRelative, digest } = require('./coldLegacyReader');

const POINTER = 'vexus-cold-active.json';

function configuration(config = {}) {
    const env = process.env;
    const hotModel = env.WhitelistEmbeddingModel?.trim() || 'google/gemini-embedding-001';
    const hotModelSig = env.EmbeddingModelSig?.trim() || hotModel;
    const model = config.model?.trim() || env.TDB_KNOWLEDGE_MODEL?.trim() || hotModel;
    const explicitColdSignature = config.modelSig?.trim() || env.TDB_KNOWLEDGE_MODEL_SIG?.trim();
    const modelSig = explicitColdSignature || (model === hotModel ? hotModelSig : model);
    // Model names may be provider aliases. The effective signature identifies the vector space.
    const sharedIdentity = modelSig === hotModelSig;
    const dimension = Number(config.dimension || env.TDB_KNOWLEDGE_DIMENSION || env.VECTORDB_DIMENSION || 3072);
    if (!Number.isInteger(dimension) || dimension < 2 || dimension > 16384) throw new Error('Invalid cold vector dimension');
    const split = (key, fallback) => String(env[key] ?? fallback).split(/[,，]/).map(x => x.trim()).filter(Boolean);
    return {
        root: path.resolve(config.root || env.TDB_KNOWLEDGE_ROOT_PATH || path.join(__dirname, '../knowledge')),
        store: path.resolve(config.store || env.TDB_KNOWLEDGE_STORE_PATH || path.join(__dirname, '../VectorStoreTDB')),
        model, dimension,
        modelSig,
        sharedLegacyModelSig: sharedIdentity ? hotModelSig : null,
        embeddingIdentity: { hotModel, coldModel: model, sameSignature: modelSig === hotModelSig,
            explicitColdSignature: Boolean(explicitColdSignature) },
        extensions: new Set(split('TDB_KNOWLEDGE_EXTENSIONS', '.md,.txt,.json,.html').map(x => `.${x.toLowerCase().replace(/^\./, '')}`)),
        exclude: new Set(split('TDB_KNOWLEDGE_EXCLUDE_FOLDERS', 'TDBdocs')),
        prefixes: split('TDB_KNOWLEDGE_IGNORE_PREFIXES', ''),
        suffixes: split('TDB_KNOWLEDGE_IGNORE_SUFFIXES', ''),
    };
}

function nativeBinding() {
    const binding = require('../rust-vexus-lite');
    if (typeof binding.VexusColdKnowledge !== 'function') {
        throw new Error('Vexus cold-store binding missing; rebuild rust-vexus-lite.');
    }
    return binding;
}

function active(config) {
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(config.store, POINTER), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (data.version !== 1 || !/^native-[a-f0-9-]{36}$/.test(data.generation)
        || data.modelSig !== config.modelSig || data.dimension !== config.dimension) {
        throw new Error('Cold active generation or embedding identity does not match configuration.');
    }
    const directory = path.join(config.store, data.generation);
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('Cold generation is not a directory');
    return { ...data, directory };
}

function createGeneration(config) {
    fs.mkdirSync(config.store, { recursive: true });
    const generation = `native-${randomUUID()}`;
    const directory = path.join(config.store, generation);
    fs.mkdirSync(directory);
    return { version: 1, generation, directory, modelSig: config.modelSig, dimension: config.dimension };
}

function publish(config, generation, details = {}) {
    const { directory, ...data } = generation;
    const tmp = path.join(directory, 'publication.json');
    const fd = fs.openSync(tmp, 'wx');
    try { fs.writeFileSync(fd, JSON.stringify({ ...details, ...data }, null, 2)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    // Exclusive publication: cannot replace a generation published by another process.
    fs.linkSync(tmp, path.join(config.store, POINTER));
}

function hasLegacy(config) {
    try {
        return fs.readdirSync(config.store).some(name =>
            name === 'tdb_knowledge_meta.sqlite' || name === '.tdb-generations' || name.endsWith('.tdb'));
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function libraryKey(library) {
    if (typeof library !== 'string' || library.includes('/') || canonicalRelative(library) !== library
        || Buffer.byteLength(library) > 120) throw new Error('Invalid cold library name');
    return Buffer.from(library).toString('hex');
}

function libraryFile(generation, library) {
    return path.join(generation.directory, `${libraryKey(library)}.sqlite`);
}

function openLibrary(config, generation, library, binding = nativeBinding()) {
    const file = libraryFile(generation, library);
    if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) throw new Error('Cold SQLite path is not a regular file');
    return new binding.VexusColdKnowledge(file, config.dimension, config.modelSig);
}

function listLibraries(generation) {
    return fs.readdirSync(generation.directory, { withFileTypes: true })
        .filter(x => x.isFile() && /^(?:[a-f0-9]{2})+\.sqlite$/.test(x.name))
        .map(x => x.name.slice(0, -7))
        .map(key => [key, Buffer.from(key, 'hex').toString('utf8')])
        .filter(([key, name]) => Buffer.from(name).toString('hex') === key)
        .map(([, name]) => name).sort();
}

function resolveSource(root, relative) {
    const key = canonicalRelative(relative);
    const file = path.join(root, ...key.split('/'));
    let parent = root;
    // Refuse to follow symlinks/junctions. Distinguish missing from unreadable.
    for (const part of key.split('/')) {
        parent = path.join(parent, part);
        const info = fs.lstatSync(parent);
        if (info.isSymbolicLink()) throw new Error(`Refusing linked cold source: ${key}`);
    }
    if (!fs.statSync(file).isFile()) throw new Error(`Not a regular cold source file: ${key}`);
    return file;
}

function identify(config, relative) {
    const key = canonicalRelative(relative);
    const parts = key.split('/');
    const leaf = parts.at(-1);
    const library = parts.length > 1 ? parts[0] : 'Root';
    if (!config.extensions.has(path.extname(leaf).toLowerCase())
        || parts.slice(0, -1).some(x => x.startsWith('.') || x === 'node_modules' || config.exclude.has(x))
        || config.prefixes.some(x => leaf.startsWith(x) || library.startsWith(x))
        || config.suffixes.some(x => leaf.endsWith(x) || library.endsWith(x))) return null;
    return { key, library };
}

function encodeVector(vector, dimension) {
    if (!vector || vector.length !== dimension) throw new Error('Embedding returned an invalid vector dimension');
    const bytes = Buffer.allocUnsafe(dimension * 4);
    let nonzero = false;
    for (let i = 0; i < dimension; i++) {
        const value = Math.fround(vector[i]);
        if (!Number.isFinite(value)) throw new Error('Embedding contains non-finite values');
        nonzero ||= value !== 0;
        bytes.writeFloatLE(value, i * 4);
    }
    if (!nonzero) throw new Error('Embedding returned a zero vector');
    return bytes;
}

async function embed(texts, config) {
    const { upstream } = require('./trustRuntime');
    const { getEmbeddingsBatch } = require('../EmbeddingUtils');
    const options = { ...upstream(), model: config.model };
    const output = [];
    for (let offset = 0; offset < texts.length; offset += 16) {
        const batch = texts.slice(offset, offset + 16);
        const vectors = await getEmbeddingsBatch(batch, options);
        if (!vectors || vectors.length !== batch.length) throw new Error('Embedding returned an incomplete batch');
        output.push(...vectors.map(vector => encodeVector(vector, config.dimension)));
    }
    return output;
}

function fileText(root, key) {
    const text = fs.readFileSync(resolveSource(root, key), 'utf8');
    return { text, checksum: digest(text) };
}

function splitText(text) {
    return require('../TextChunker').chunkText(text).filter(x => typeof x === 'string' && x.trim());
}

module.exports = {
    configuration, nativeBinding, active, createGeneration, publish, hasLegacy,
    openLibrary, libraryFile, listLibraries, resolveSource, identify, encodeVector, embed, fileText, splitText,
};