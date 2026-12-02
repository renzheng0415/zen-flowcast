<template>
  <section class="review-card">
    <h2>同题跨平台对比</h2>
    <p class="review-hint">根据标题和发布时间匹配，建议人工复核。</p>
    <p v-if="!matches.length" class="review-hint">暂无匹配作品</p>
    <article v-for="(pair, index) in matches.slice(0, 10)" :key="index" class="pair">
      <div v-for="(item, position) in [pair.left, pair.right]" :key="position" class="pair-line">
        <span class="platform">{{ item.platform }}</span><span :title="item.title">{{ item.title }}</span>
        <b>{{ item.views == null ? '—' : item.views.toLocaleString('zh-CN') }}</b>
        <div class="meter"><i :style="{ width: width(item.views, pair) }" /></div>
      </div>
    </article>
  </section>
</template>
<script>
export default {
  props: { matches: { type: Array, required: true } },
  methods: {
    width(value, { left, right }) {
      const max = Math.max(left.views || 0, right.views || 0);
      return `${max ? (value || 0) / max * 100 : 0}%`;
    },
  },
};
</script>
<style scoped>
.pair { padding:12px 0; border-top:1px solid var(--line-soft); }
.pair-line { display:grid; grid-template-columns:74px minmax(0,1fr) auto; gap:6px 9px; align-items:center; margin:8px 0; }
.pair-line span { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.platform { color:var(--accent-ink); }
.meter { grid-column:2 / -1; height:5px; background:var(--bg-muted); border-radius:5px; }
.meter i { display:block;height:100%;border-radius:5px;background:var(--brand-gradient); }
</style>
