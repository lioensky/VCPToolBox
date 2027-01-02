'use strict';

const nativeBinding = require('./index.js');

const EXPECTED_EXPORTS = [
  'VexusIndex',
  'VexusWatcher',
  'VexusColdKnowledge',
  'ThreadVectors',
  'NativeKnowledgeRuntime',
];

const EXPECTED_RUNTIME_METHODS = [
  'capabilities',
  'openAndInitStore',
  'storeState',
  'healthCheck',
  'readMetaStarPool',
  'executeExternalRerank',
  'openThreadVectors',
];

function inspectNativeAbi(binding = nativeBinding) {
  const missingExports = EXPECTED_EXPORTS.filter(
    (name) => typeof binding?.[name] !== 'function'
  );
  const proto = binding?.NativeKnowledgeRuntime?.prototype;
  const missingMethods = proto
    ? EXPECTED_RUNTIME_METHODS.filter((name) => typeof proto[name] !== 'function')
    : [...EXPECTED_RUNTIME_METHODS];

  const complete = missingExports.length === 0 && missingMethods.length === 0;
  const details = [
    ...(missingExports.length ? [`缺少导出: ${missingExports.join(', ')}`] : []),
    ...(missingMethods.length ? [`缺少原型方法: ${missingMethods.join(', ')}`] : []),
  ].join('；');
  const notice = complete
    ? null
    : `[rust-vexus-lite] 当前预编译原生扩展 (${process.platform}-${process.arch}) ABI 版本滞后（${details}）。基础兼容功能将继续降级运行；如需完整原生知识库能力请在仓库内执行: cd rust-vexus-lite && npm run build`;

  return Object.freeze({
    complete,
    platform: process.platform,
    arch: process.arch,
    missingExports: Object.freeze(missingExports),
    missingMethods: Object.freeze(missingMethods),
    notice,
  });
}

const abiStatus = inspectNativeAbi(nativeBinding);
if (!abiStatus.complete) {
  console.warn(`⚠️ ${abiStatus.notice}`);
}

module.exports = {
  ...nativeBinding,
  abiStatus,
  inspectNativeAbi,
  getAbiNotice: () => abiStatus.notice,
};
