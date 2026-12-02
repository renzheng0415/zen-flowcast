<template>
  <div class="review-kpis">
    <section v-for="item in items" :key="item.label" class="review-card">
      <div>{{ item.label }}</div>
      <strong>{{ item.value }}</strong>
    </section>
  </div>
</template>
<script>
export default {
  props: { summary: { type: Object, required: true }, platforms: { type: Number, required: true } },
  computed: {
    items() {
      const s = this.summary;
      const format = (n) => n == null ? '—' : new Intl.NumberFormat('zh-CN').format(n);
      return [
        { label: '作品数', value: format(s.workCount) },
        { label: '累计播放', value: format(s.views) },
        { label: '累计互动', value: format(s.interactions) },
        { label: '互动率', value: s.engagementRate == null ? '—' : `${(s.engagementRate * 100).toFixed(2)}%` },
        { label: '平台数', value: format(this.platforms) },
      ];
    },
  },
};
</script>
<style scoped>
.review-kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(132px,1fr)); gap:12px; }
.review-kpis section { color:var(--ink-3); }
strong { display:block; margin-top:8px; color:var(--ink); font-size:28px; font-variant-numeric:tabular-nums; }
</style>
