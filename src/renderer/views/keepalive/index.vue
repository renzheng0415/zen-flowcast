<template>
  <div class="review-page" v-loading="busy">
    <header class="review-header review-hero">
      <div><h1>视频号长续航</h1><p>巡检登录状态，在需要重新扫码时提醒。</p></div>
      <el-button size="small" type="primary" :disabled="form.mode === 'off'" @click="refresh(true)">立即检查</el-button>
    </header>
    <div class="review-columns">
      <section class="review-card">
        <h2>巡检设置</h2>
        <el-form :model="form" label-position="top" size="small">
          <el-form-item label="执行方式">
            <el-radio-group v-model="form.mode" size="small">
              <el-radio-button label="local">本机</el-radio-button>
              <el-radio-button label="cloud">云端</el-radio-button>
              <el-radio-button label="off">关闭</el-radio-button>
            </el-radio-group>
          </el-form-item>
          <template v-if="form.mode === 'local'">
            <p class="review-hint">在这台电脑登录视频号。电脑休眠或关机期间，巡检暂停。提醒从首次确认在线起算，具体有效期由平台决定。</p>
            <el-form-item label="检查间隔范围（分钟）">
              <el-input-number v-model="form.checkIntervalMin" :min="5" :max="240" />
              <span> 至 </span><el-input-number v-model="form.checkIntervalMax" :min="form.checkIntervalMin" :max="240" />
            </el-form-item>
            <el-form-item label="会话时长提醒（小时）"><el-input-number v-model="form.expiryWarnHours" :min="1" :max="48" /></el-form-item>
            <el-form-item label="桌面通知"><el-switch v-model="form.desktopNotify" /></el-form-item>
            <el-form-item label="Webhook（选填）"><el-input v-model="form.webhookUrl" show-password :placeholder="form.hasWebhook ? '已保存，留空沿用' : 'HTTPS 地址'" /></el-form-item>
            <el-form-item label="Webhook 类型">
              <el-select v-model="form.webhookType"><el-option v-for="(label, key) in webhookTypes" :key="key" :value="key" :label="label" /></el-select>
            </el-form-item>
          </template>
          <template v-if="form.mode === 'cloud'">
            <p class="review-hint">在负责发布的服务器上扫码登录。桌面端从该服务器读取状态。</p>
            <el-form-item label="云服务器地址"><el-input v-model="form.cloudBaseUrl" placeholder="https:// 或本机 SSH 转发地址" /></el-form-item>
            <el-form-item label="访问令牌"><el-input v-model="form.apiToken" show-password :placeholder="form.hasToken ? '已保存，留空沿用' : '云端 API 令牌'" /></el-form-item>
          </template>
        </el-form>
        <div class="review-actions">
          <el-button size="small" type="primary" @click="task('save')">保存设置</el-button>
          <el-button v-if="form.mode === 'local' && form.hasWebhook" size="small" @click="task('test-webhook')">发送测试通知</el-button>
          <el-button v-if="form.mode === 'local' && form.hasWebhook" size="small" @click="task('clear-webhook')">清除 Webhook</el-button>
          <el-button v-if="form.mode === 'local'" size="small" @click="task('generate-daemon')">导出后台巡检模板</el-button>
          <el-button v-if="form.mode === 'local'" size="small" type="warning" :disabled="busy" @click="talent('login-talent')">带货助手登录（长续航）</el-button>
          <el-button v-if="form.mode === 'local'" size="small" :disabled="busy" @click="talent('probe-talent')">检测带货助手锚</el-button>
          <el-button v-if="form.mode === 'local'" size="small" type="primary" :disabled="busy" @click="talent('revive')">立即借道换票</el-button>
          <el-button v-if="form.mode === 'cloud'" size="small" @click="task('test-cloud')">测试已保存的连接</el-button>
        </div>
      </section>
      <section class="review-card">
        <h2>会话状态</h2>
        <p class="review-hint">{{ message || (status.checkedAt ? `上次检查 ${formatted(status.checkedAt)}` : '等待首次检查') }}</p>
        <el-table :data="status.accounts || []" empty-text="暂无已检查的账号">
          <el-table-column prop="label" label="账号" min-width="105" show-overflow-tooltip />
          <el-table-column label="状态" min-width="102"><template #default="{ row }">{{ statuses[row.status] || statuses.unknown }}</template></el-table-column>
          <el-table-column label="会话时长" min-width="105"><template #default="{ row }"><span v-if="row.ageHours != null">{{ row.ageHours.toFixed(1) }} 小时</span><span v-else>—</span></template></el-table-column>
          <el-table-column label="最近确认在线" min-width="145"><template #default="{ row }">{{ formatted(row.lastOkAt) }}</template></el-table-column>
          <el-table-column label="带货助手锚" min-width="110"><template #default="{ row }">
            <span :class="row.talentLoggedIn ? 'talent-ok' : 'talent-off'">{{ row.talentLoggedIn ? '在线' : '未登录' }}</span>
          </template></el-table-column>
          <el-table-column label="锚到期" min-width="120"><template #default="{ row }">{{ row.talentExpiresAt ? formatted(row.talentExpiresAt) : '—' }}</template></el-table-column>
          <el-table-column label="换票" min-width="150"><template #default="{ row }">
            <span v-if="row.revivedCount">{{ row.revivedCount }} 次{{ row.revivedAt ? '／' + formatted(row.revivedAt) : '' }}</span>
            <span v-else>—</span>
          </template></el-table-column>
        </el-table>
      </section>
    </div>
  </div>
</template>
<style scoped>
.talent-ok { color: #1a9c62; }
.talent-off { color: #c45656; }
</style>
<script>
import { ipcRenderer } from 'electron';
import { normalizeKeepaliveConfig } from '../../../shared/keepaliveConfig.js';
export default {
  data: () => ({
    form: normalizeKeepaliveConfig(), status: { accounts: [] }, busy: false, timer: null, message: '',
    statuses: { healthy: '在线', expiring_soon: '到提醒时间', expired: '需要扫码', network_warn: '连接异常', unknown: '待确认' },
    webhookTypes: { generic: '通用', feishu: '飞书', wecom: '企业微信', dingtalk: '钉钉' },
  }),
  async created() {
    try {
      this.form = await ipcRenderer.invoke('keepalive:get-config');
      await this.refresh();
      this.startPolling();
    } catch (error) { this.message = error.message; }
  },
  beforeDestroy() { clearInterval(this.timer); },
  methods: {
    formatted(value) { return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'; },
    startPolling() {
      clearInterval(this.timer);
      this.timer = setInterval(() => { if (!this.busy) this.refresh(); }, this.form.mode === 'cloud' ? this.form.pollIntervalSec * 1000 : 30000);
    },
    async refresh(check = false) {
      if (check) this.busy = true;
      try {
        this.status = await ipcRenderer.invoke(check ? 'keepalive:check-now' : 'keepalive:get-status');
        this.message = this.status.skipped ? '有发布任务在运行，本次暂缓巡检。' : '';
      } catch (error) { this.message = error.message; }
      finally { if (check) this.busy = false; }
    },
    async talent(action) {
      this.busy = true;
      this.message = '';
      try {
        const result = await ipcRenderer.invoke(`keepalive:${action}`);
        if (action === 'probe-talent') {
          this.message = result && result.ok
            ? `带货助手锚正常（绑定视频号 ${result.finderCount || 0} 个，${result.finder || '—'}）`
            : `带货助手不可用：${(result && result.result) || 'unknown'}`;
        } else if (action === 'revive') {
          this.message = result && result.ok ? '借道换票成功，视频号会话已续期' : `借道换票未成功：${(result && result.result) || 'unknown'}`;
        } else {
          this.message = result && result.ok ? '带货助手登录并换票成功' : `带货助手登录未完成（退出码 ${result && result.exitCode}）`;
        }
        await this.refresh();
      } catch (error) {
        this.message = error.message;
      } finally {
        this.busy = false;
      }
    },
    async task(name) {
      this.busy = true;
      try {
        if (name === 'save' || name === 'clear-webhook') {
          this.form = await ipcRenderer.invoke('keepalive:save-config', { ...this.form, clearWebhook: name === 'clear-webhook' });
          this.$message.success('设置已保存');
          this.startPolling();
          await this.refresh();
        } else {
          const result = await ipcRenderer.invoke(`keepalive:${name}`);
          if (result?.canceled) return;
          if (result?.ok === false) throw new Error('云端未报告就绪');
          this.$message.success(name === 'generate-daemon' ? '模板已导出到选定目录' : '测试通过');
        }
      } catch (error) { this.$message.error(error.message); }
      finally { this.busy = false; }
    },
  },
};
</script>
<style scoped>
.review-hint { line-height:1.6; margin-bottom:12px; }.el-input-number { width:115px; }.el-form-item { margin-bottom:14px; }
</style>

<style lang="scss" src="../dataReview/review-layout.scss"></style>
