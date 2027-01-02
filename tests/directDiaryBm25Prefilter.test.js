'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DirectDiaryTextProcessor = require('../Plugin/RAGDiaryPlugin/DirectDiaryTextProcessor');

function createProcessor() {
    return new DirectDiaryTextProcessor({
        dailyNoteRootPath: process.cwd(),
        logger: { log() {}, warn() {}, error() {} }
    });
}

test('sanitizeUserInputForBM25 strips markdown image/link URLs and bare URLs while preserving semantic text', () => {
    const processor = createProcessor();

    const imgWithFilenameAlt = '看看这个 ![Camera_178953.jpg](http://127.0.0.1:6005/images/Camera_178953.jpg) 怎么样';
    assert.equal(processor.sanitizeUserInputForBM25(imgWithFilenameAlt), '看看这个 怎么样');

    const imgWithSemanticAlt = '分享一张 ![夕阳下的校园操场](https://cdn.example.com/assets/sunset.webp)';
    assert.equal(processor.sanitizeUserInputForBM25(imgWithSemanticAlt), '分享一张 夕阳下的校园操场');

    const linkAndBareUrl = '参考 [RiverMemo 设计文档](https://example.com/docs/spec.html) 和 file:///D:/attachments/a.png';
    assert.equal(processor.sanitizeUserInputForBM25(linkAndBareUrl), '参考 RiverMemo 设计文档 和');

    const localMediaPath = '附件在 D:\\UserData\\attachments\\photo_01.jpeg 里面';
    assert.equal(processor.sanitizeUserInputForBM25(localMediaPath), '附件在 里面');
});

test('isStrongBM25PrefilterTerm rejects media extensions and URL noise tokens while keeping technical terms', () => {
    const processor = createProcessor();

    for (const noise of ['jpg', 'JPG', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'pdf', 'http', 'https', 'www', 'com', 'localhost', 'images']) {
        assert.equal(processor.isStrongBM25PrefilterTerm(noise), false, `expected noise token "${noise}" to be rejected`);
    }

    for (const valid of ['rivermemo', 'vcptoolbox', 'sqlite', 'json', 'onering', '时间线']) {
        assert.equal(processor.isStrongBM25PrefilterTerm(valid), true, `expected valid token "${valid}" to be accepted`);
    }
});

test('selectBM25PrefilterTerms does not emit jpg/http/images for image-bearing messages', () => {
    const processor = createProcessor();
    const sanitized = processor.sanitizeUserInputForBM25(
        '![img](http://127.0.0.1:6005/images/a.jpg) 请帮我查一下 RiverMemo 的时间线配置'
    );
    const tokens = processor.tokenize(sanitized);
    const terms = processor.selectBM25PrefilterTerms(tokens);

    assert.ok(!terms.includes('jpg'), `unexpected jpg in terms: ${terms.join(',')}`);
    assert.ok(!terms.includes('http'), `unexpected http in terms: ${terms.join(',')}`);
    assert.ok(!terms.includes('images'), `unexpected images in terms: ${terms.join(',')}`);
    assert.ok(terms.includes('rivermemo'), `expected rivermemo in terms: ${terms.join(',')}`);
});
