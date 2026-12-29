const fs = require('fs'),
    path = require('path');
module.exports = async ({ baseUrl, tmp }) => {
    const r = await fetch(baseUrl + '/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ board: '自由广场', title: '重复楼号样本', maid: '甲', content: '样本主帖' }),
    });
    const { filename, uid } = await r.json();
    const file = path.join(tmp, 'VCP论坛', filename);
    for (let i = 1; i <= 31; i++)
        fs.appendFileSync(
            file,
            `\n\n---\n### 楼层 #${i === 30 ? 29 : i}\n**回复者:** ${i % 2 ? '乙' : '丙'}\n**时间:** ${new Date(1700000000000 + i * 1000).toISOString()}\n\n样本正文${i}\n`
        );
    return uid;
};
