import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { ElMessageBox, provideGlobalConfig } from 'element-plus';
import zhCn from 'element-plus/es/locale/lang/zh-cn';
// 样式一次性全量引入；组件本身由 unplugin-vue-components 在模板处按需 import，
// 因此这里不再 `app.use(ElementPlus)`（那会把整库注册进去，产物多出约 950KB）
import 'element-plus/dist/index.css';
import App from './App.vue';
import router from './router';
import { registerIcons } from './icons';
import './styles/tokens.css';
import './styles/base.css';
import './styles/element-override.css';

const app = createApp(App);

app.use(createPinia());
app.use(router);

// 全局中文 locale（组件按需注册，但 locale 是全局配置，体积可忽略）：
// 1) provideGlobalConfig 注入到 app 级 —— 分页「共 N 条」、日期选择器、空状态等模板组件读这里；
//    global=true 同时写入模块级 globalConfig，ElMessage 等脱离组件树的服务兜底读它。
// 2) ElMessageBox 是命令式服务、渲染在组件树之外，必须 app.use 让它拿到 appContext，
//    否则确认弹窗按钮永远显示英文默认文案 OK / Cancel。
provideGlobalConfig({ locale: zhCn }, app, true);
app.use(ElMessageBox);

// 按需注册图标（全量注册会把 293 个图标全部打进产物，实际只用到二十来个）
registerIcons(app);

app.mount('#app');
