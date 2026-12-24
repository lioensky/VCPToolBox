'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { buildDynamicFoldObject } = require(path.join(__dirname, '..', 'modules', 'foldProtocol.js'));
const {
    injectStaticPluginPlaceholders,
    injectStaticPluginPlaceholdersInMessages
} = require(path.join(__dirname, '..', 'modules', 'messageProcessor.js'));

function makeSkillBridgeValue() {
    const doc = [
        '[===vcp_fold: 0.0 ===]',
        '当前共暴露 3 个 Skill 索引。',
        '',
        '[===vcp_fold: 0.35 ::desc: 《六爻占卜与大六壬断卦》===]',
        '- Skill: liuyao-divination',
        '- 路径: /data/VCPToolBox/Plugin/SkillBridge/SKILL/liuyao-divination/SKILL.md',
        '',
        'LIUYAO_BODY_CONTENT',
        '',
        '[===vcp_fold: 0.35 ::desc: 《GLSL 着色器特效》===]',
        '- Skill: shader-dev',
        '- 路径: /data/VCPToolBox/Plugin/SkillBridge/SKILL/shader-dev/SKILL.md',
        '',
        'SHADER_BODY_CONTENT',
        '',
        '[===vcp_fold: 0.35 ::desc: 《Word 文档生成》===]',
        '- Skill: minimax-docx',
        '- 路径: /data/VCPToolBox/Plugin/SkillBridge/SKILL/minimax-docx/SKILL.md',
        '',
        'DOCX_BODY_CONTENT'
    ].join('\n');

    return buildDynamicFoldObject({
        content: doc,
        pluginDescription: 'Skill 技能目录',
        strategy: 'toolbox_block_similarity'
    });
}

function makePluginManager(skillBridgeValue) {
    const map = new Map([
        ['VCPSkillBridge', { value: skillBridgeValue, serverId: 'local' }]
    ]);
    return {
        getAllPlaceholderValues: () => map,
        messagePreprocessors: new Map()
    };
}

function makeRagPlugin(scoreMap) {
    return {
        ragParams: {},
        async getSingleEmbeddingCached(text) {
            for (const [key, vec] of Object.entries(scoreMap)) {
                if (String(text).includes(key)) return vec;
            }
            return [0, 0, 1];
        },
        _getWeightedAverageVector(vectors) {
            return vectors.find(v => Array.isArray(v)) || [0, 0, 1];
        }
    };
}

test('带参 {{VCPSkillBridge:a,b}} 在 Full 模式下仅展开指定 Skill 且不带全量总览', async () => {
    const pm = makePluginManager(makeSkillBridgeValue());
    const text = '[[VCPStaticFold::Full]]挂载：{{VCPSkillBridge:liuyao-divination,shader-dev}}';
    const result = await injectStaticPluginPlaceholders(text, {
        pluginManager: pm,
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });

    assert.ok(result.includes('LIUYAO_BODY_CONTENT'));
    assert.ok(result.includes('SHADER_BODY_CONTENT'));
    assert.equal(result.includes('DOCX_BODY_CONTENT'), false);
    assert.equal(result.includes('当前共暴露 3 个 Skill 索引'), false);
});

test('兼容中文全角冒号与全角逗号 {{VCPSkillBridge：a，b}}', async () => {
    const pm = makePluginManager(makeSkillBridgeValue());
    const text = '[[VCPStaticFold::Full]]挂载：{{VCPSkillBridge：liuyao-divination，shader-dev}}';
    const result = await injectStaticPluginPlaceholders(text, {
        pluginManager: pm,
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });

    assert.ok(result.includes('LIUYAO_BODY_CONTENT'));
    assert.ok(result.includes('SHADER_BODY_CONTENT'));
    assert.equal(result.includes('DOCX_BODY_CONTENT'), false);
});

test('Auto 模式下按各块相似度独立折叠，未命中与无 RAG 均静默返回空串', async () => {
    const pm = makePluginManager(makeSkillBridgeValue());
    pm.messagePreprocessors.set('RAGDiaryPlugin', makeRagPlugin({
        '六爻': [1, 0, 0],
        '着色器': [0, 1, 0],
        '查询六爻卦': [1, 0, 0],
        '今天天气不错': [0, 0, 1]
    }));

    const hitOne = await injectStaticPluginPlaceholders('前置[{{VCPSkillBridge:liuyao-divination,shader-dev}}]后置', {
        pluginManager: pm,
        messages: [{ role: 'user', content: '查询六爻卦' }],
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });
    assert.ok(hitOne.includes('LIUYAO_BODY_CONTENT'));
    assert.equal(hitOne.includes('SHADER_BODY_CONTENT'), false);
    assert.equal(hitOne.includes('信息不可用'), false);

    const hitNone = await injectStaticPluginPlaceholders('前置[{{VCPSkillBridge:liuyao-divination,shader-dev}}]后置', {
        pluginManager: pm,
        messages: [{ role: 'user', content: '今天天气不错' }],
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });
    assert.equal(hitNone, '前置[]后置');

    const noRagPm = makePluginManager(makeSkillBridgeValue());
    const noRagResult = await injectStaticPluginPlaceholders('前置[{{VCPSkillBridge:liuyao-divination}}]后置', {
        pluginManager: noRagPm,
        messages: [{ role: 'user', content: '查询六爻卦' }],
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });
    assert.equal(noRagResult, '前置[]后置');
});

test('Lite 模式下带参占位符静默返回空串，不回退“信息不可用”', async () => {
    const pm = makePluginManager(makeSkillBridgeValue());
    const result = await injectStaticPluginPlaceholders('[[VCPStaticFold::Lite]]头{{VCPSkillBridge:liuyao-divination}}尾', {
        pluginManager: pm,
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });
    assert.equal(result, '头尾');
});

test('多占位符并列、顺序交叉去重与跨消息去重', async () => {
    const pm = makePluginManager(makeSkillBridgeValue());
    const expanded = new Set();
    const singleMsg = '[[VCPStaticFold::Full]]A={{VCPSkillBridge:liuyao-divination,shader-dev}} B={{VCPSkillBridge:shader-dev,minimax-docx}}';
    const res1 = await injectStaticPluginPlaceholders(singleMsg, {
        pluginManager: pm,
        expandedStaticPlaceholders: expanded,
        DEBUG_MODE: false
    });

    assert.equal((res1.match(/LIUYAO_BODY_CONTENT/g) || []).length, 1);
    assert.equal((res1.match(/SHADER_BODY_CONTENT/g) || []).length, 1);
    assert.equal((res1.match(/DOCX_BODY_CONTENT/g) || []).length, 1);

    const messages = [
        { role: 'system', content: '[[VCPStaticFold::Full]]{{VCPSkillBridge:liuyao-divination}}' },
        { role: 'system', content: '[[VCPStaticFold::Full]]{{VCPSkillBridge:liuyao-divination,shader-dev}}' }
    ];
    const resMsgs = await injectStaticPluginPlaceholdersInMessages(messages, {
        pluginManager: pm,
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });
    assert.ok(resMsgs[0].content.includes('LIUYAO_BODY_CONTENT'));
    assert.equal(resMsgs[1].content.includes('LIUYAO_BODY_CONTENT'), false);
    assert.ok(resMsgs[1].content.includes('SHADER_BODY_CONTENT'));
});

test('全量 {{VCPSkillBridge}} 已展开时跳过带参占位符；部分拼错不连坐，全错静默为空', async () => {
    const pm = makePluginManager(makeSkillBridgeValue());
    const fullAndParam = '[[VCPStaticFold::Full]]{{VCPSkillBridge}} | {{VCPSkillBridge:liuyao-divination}}';
    const fullRes = await injectStaticPluginPlaceholders(fullAndParam, {
        pluginManager: pm,
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });
    assert.equal((fullRes.match(/LIUYAO_BODY_CONTENT/g) || []).length, 1);

    const partialTypo = '[[VCPStaticFold::Full]]{{VCPSkillBridge:liuyao-divination,not-exist-skill}}';
    const partialRes = await injectStaticPluginPlaceholders(partialTypo, {
        pluginManager: pm,
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });
    assert.ok(partialRes.includes('LIUYAO_BODY_CONTENT'));
    assert.equal(partialRes.includes('信息不可用'), false);

    const allTypo = '[[VCPStaticFold::Full]]头{{VCPSkillBridge:ghost-a,ghost-b}}尾';
    const allTypoRes = await injectStaticPluginPlaceholders(allTypo, {
        pluginManager: pm,
        expandedStaticPlaceholders: new Set(),
        DEBUG_MODE: false
    });
    assert.equal(allTypoRes, '头尾');
});