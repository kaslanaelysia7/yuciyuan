/* 云端账号配置（公开模板）
 *
 * 这里留空 = 不启用云端账号。App 照常能用：本机 Key 模式、聊天、记忆、
 * 生日、打卡全部不依赖云；只是「注册 / 登录账号」那一行入口不显示。
 *
 * 想启用，就把你自己的对象复制到 cloud.config.local.js：
 *
 *   window.YCY_CLOUD_LOCAL = {
 *     endpoint: 'https://你的应用域名',
 *     publishableKey: 'wbpk_...',
 *     oauthRelayBaseUrl: '',   // 不用第三方登录可以留空
 *   };
 *
 * 两个文件的区别：
 *   - cloud.config.js       这个文件，入库，给别人看的空模板
 *   - cloud.config.local.js 你自己的真实配置，不进仓库、不参与分发
 *
 * 注意 publishableKey 是「可公开的客户端 key」，但它绑的是你的云应用：
 * 它一旦进仓库，任何人都能往你的数据库写数据、花你的额度。
 */
window.YCY_CLOUD = window.YCY_CLOUD || {};
