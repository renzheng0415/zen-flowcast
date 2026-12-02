<template>
  <section class="review-card">
    <h2>发布时间表现</h2>
    <p class="review-hint">UTC+8 · 每小时作品的播放中位数</p>
    <svg viewBox="0 0 475 130" role="img" aria-label="24小时作品播放中位数分布">
      <path d="M0 106H475" class="axis" />
      <g v-for="(bucket, h) in hours" :key="h">
        <title>{{ h }} 时 · {{ bucket ? `${bucket.workCount} 条，播放中位数 ${bucket.medianViews ?? '—'}` : '暂无样本' }}</title>
        <rect :x="h * 19.8 + 4" :y="106 - height(bucket)" width="12" :height="height(bucket)" rx="3" :class="{ highlight: topHours.includes(h) }" />
        <text v-if="h % 4 === 0" :x="h * 19.8 + 4" y="125">{{ String(h).padStart(2, '0') }}</text>
      </g>
    </svg>
    <div v-if="topHours.length" class="review-hint">有至少 3 条已知播放作品的领先时段 {{ topHours.map(h => `${String(h).padStart(2, '0')}:00`).join('、') }}</div>
    <div class="weekdays"><div v-for="item in weekdays" :key="item.key"><span>{{ item.label }}</span><b>{{ item.workCount }}</b></div></div>
  </section>
</template>
<script>
export default {
  props: { buckets: { type: Array, required: true }, weekdays: { type: Array, required: true } },
  computed: {
    hours() { return Array.from({ length: 24 }, (_, hour) => this.buckets.find((item) => item.hour === hour)); },
    max() { return Math.max(1, ...this.buckets.map((item) => item.medianViews || 0)); },
    topHours() {
      return this.buckets.filter((item) => item.medianViews != null && item.viewCount >= 3)
        .sort((a, b) => b.medianViews - a.medianViews).slice(0, 3).map((item) => item.hour);
    },
  },
  methods: { height(item) { return item?.medianViews == null ? 0 : Math.max(2, item.medianViews / this.max * 88); } },
};
</script>
<style scoped>
svg { display:block; width:100%; max-height:190px; margin:10px 0; }
rect { fill:var(--brand-blue); } .highlight { fill:var(--brand-pink); }
.axis { stroke:var(--line); } text { fill:var(--ink-3); font-size:10px; }
.weekdays { display:flex; flex-wrap:wrap; gap:8px; margin-top:14px; }.weekdays div { padding:7px 10px; background:var(--bg-sunk); border-radius:8px; }.weekdays b { margin-left:7px; }
</style>
