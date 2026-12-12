# 视觉迭代记录 · 2026-12-13

## 原状
原生控件未继承字体，黑色粗标题、GrayText硬边框、pre等宽历史；iframe最低340px造成多余留白。用户反馈字体UI与同卡片不搭、第一眼生硬。

## 宿主取证
子代理只读解压magpie 0.1.5560内嵌assets/app.css到内存，确认Windows字体Segoe UI Variable Text / Segoe UI / Microsoft YaHei UI / Microsoft YaHei；body13px/1.4；控件27px、输入12.5px/圆角7px、按钮12px/圆角6px；fg-2 #4b4b53、line #e3e3e8。

## 第1轮
共享redeem.css用于入口和服务页。去粗标题、所有控件继承字体、细灰边框、简化说明、body内容高度自适应、空反馈不占位、历史去等宽并翻译balance/used，时间去ISO分隔符截至分钟（保留上游时钟，不声称已转换时区）。
真实GUI视觉模型评8/10；意见：外层嵌套边框与右侧无框重载按钮。外层是宿主panel容器，保留；调整重载为同排描边按钮。

## 第2轮
真实GUI截图generated-images/keyruo-style-final.png：上方宿主模型控件与兑换区字体/边框/尺寸基本一致；三个按钮同排。visual_diff第1轮→第2轮：870x680，1区域，diff=0.16%（仅记录按钮有意调整差异，不作为和宿主完全等同的证明）。
真实账号选择与历史读取成功，3条掩码记录正常显示。没有提交任何兑换码。

## 回归及部署
node --test --test-timeout=20000 'tests/*.test.mjs'：181/181通过；node scripts/check.mjs：259项通过；git diff --check通过。
本机改用本仓库本地路径spec，移除旧GitHub SHA注册，避免双插件；off/on热加载后provider on。未修改版本号/提交/推送/发Release。magpie PID1880未变，版本0.1.5560。
配置四项备份20261213-054145保留。最终截图保留；中间截图/像素diff清理，结果数字保留本文。
