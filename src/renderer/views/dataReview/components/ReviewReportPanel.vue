<template>
  <section class="review-card">
    <div class="review-header">
      <h2>复盘报告</h2>
      <div class="review-actions">
        <el-button size="small" @click="copy">复制 Markdown</el-button>
        <el-button size="small" @click="$emit('export', 'md')">导出 Markdown</el-button>
        <el-button size="small" type="primary" @click="$emit('export', 'csv')">导出 CSV</el-button>
      </div>
    </div>
    <details><summary>预览报告</summary><pre>{{ markdown }}</pre></details>
  </section>
</template>
<script>
import { clipboard } from 'electron';
export default {
  props: { markdown: { type: String, required: true } },
  methods: { copy() { clipboard.writeText(this.markdown); this.$message.success('已复制报告'); } },
};
</script>
<style scoped>
summary { cursor:pointer;color:var(--accent-ink); } pre { overflow:auto; max-height:360px; white-space:pre-wrap; background:var(--bg-sunk); padding:14px; border-radius:8px; }
</style>
