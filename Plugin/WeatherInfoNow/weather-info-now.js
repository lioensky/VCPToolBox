const fs = require('fs').promises;
const path = require('path');
const { getFreshWeather, parseWeatherTime } = require('../WeatherReporter/weather-data');

const WEATHER_REPORTER_JSON_CACHE = path.join(__dirname, '../WeatherReporter/weather_cache.json');

async function main() {
    try {
        const data = await fs.readFile(WEATHER_REPORTER_JSON_CACHE, 'utf-8');
        const currentTime = Date.now();
        const weatherData = getFreshWeather(JSON.parse(data), currentTime);
        let now = weatherData.now;
        let minDiff = now ? Math.abs(currentTime - parseWeatherTime(now.obsTime)) : Infinity;

        for (const hour of weatherData.hourly) {
            const diff = Math.abs(currentTime - parseWeatherTime(hour.fxTime));
            if (diff < minDiff) {
                minDiff = diff;
                now = hour;
            }
        }

        let output = '[实时天气信息暂不可用]';
        if (now) {
            output = `【当前天气】${now.text}，温度 ${now.temp}℃`;
            if (now.windDir && now.windScale) {
                output += `，${now.windDir}${now.windScale}级`;
            }
            const air = weatherData.airQuality;
            if (air && air.category) {
                output += `，空气质量：${air.category}(${air.aqi})`;
            }
        }

        const warnings = weatherData.warning;
        if (warnings === null) {
            output += '\n【天气预警】本次数据源未返回预警信息。';
        } else if (warnings.length === 0) {
            output += '\n【天气预警】当前无有效预警。';
        } else {
            output += '\n【天气预警详情】';
            for (const w of warnings) {
                output += `\n- ${w.title || w.typeName || '气象预警'}`;
                if (w.text) output += `：${w.text}`;
            }
        }

        output += `\n数据更新时间: ${new Date(weatherData.sourceUpdatedAt || weatherData.lastUpdate).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`;
        process.stdout.write(output);
    } catch (error) {
        if (error.code === 'ENOENT') {
            process.stdout.write('[等待 WeatherReporter 插件生成数据...]');
        } else {
            process.stdout.write(`[获取实时天气简报失败: ${error.message}]`);
        }
    }
}

main();