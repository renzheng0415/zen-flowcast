<template>
  <section class="review-card">
    <h2>作品榜单</h2>
    <el-table :data="ranked" :default-sort="{ prop: 'views', order: 'descending' }" @sort-change="sort" empty-text="暂无符合条件的作品">
      <el-table-column label="排名" width="66"><template #default="{ $index }"><span :class="`rank rank-${offset + $index + 1}`">{{ offset + $index + 1 }}</span></template></el-table-column>
      <el-table-column prop="title" label="作品" min-width="240" show-overflow-tooltip />
      <el-table-column prop="platform" label="平台" width="86" />
      <el-table-column prop="views" label="播放" sortable="custom" width="100" :formatter="number" />
      <el-table-column prop="interactions" label="互动" sortable="custom" width="95" :formatter="number" />
      <el-table-column prop="engagementRate" label="互动率" sortable="custom" width="105" :formatter="rate" />
      <el-table-column prop="fansDelta" label="涨粉" sortable="custom" width="90" :formatter="number" />
      <el-table-column prop="followRate" label="转粉率" sortable="custom" width="105" :formatter="rate" />
      <el-table-column prop="longTailPlayDelta" label="封闭后增量" sortable="custom" width="122" :formatter="number" />
      <el-table-column label="表现" min-width="145"><template #default="{ row }">{{ row.tags.join(' / ') || '—' }}</template></el-table-column>
    </el-table>
    <el-pagination v-if="works.length > limit" layout="prev, pager, next" :page-size="limit" :total="works.length" :current-page.sync="page" />
  </section>
</template>
<script>
export default {
  props: { works: { type: Array, required: true } },
  data: () => ({ key: 'views', direction: 'descending', page: 1, limit: 15 }),
  watch: { works() { this.page = 1; } },
  computed: {
    offset() { return (this.page - 1) * this.limit; },
    ranked() {
      const sign = this.direction === 'ascending' ? 1 : -1;
      return [...this.works].sort((a, b) => {
        const left = a[this.key];
        const right = b[this.key];
        if (left == null) return right == null ? 0 : 1;
        if (right == null) return -1;
        return sign * (left - right);
      }).slice(this.offset, this.offset + this.limit);
    },
  },
  methods: {
    sort({ prop, order }) { this.key = prop || 'views'; this.direction = order || 'descending'; this.page = 1; },
    number(row, column, value) { return value == null ? '—' : Number(value).toLocaleString('zh-CN'); },
    rate(row, column, value) { return value == null ? '—' : `${(value * 100).toFixed(2)}%`; },
  },
};
</script>
<style scoped>
.rank { display:inline-grid; place-items:center; width:27px; height:27px; border-radius:8px; background:var(--bg-muted); }
.rank-1,.rank-2,.rank-3 { color:#fff; font-weight:700; }
.rank-1 { background:var(--rank-1); }.rank-2 { background:var(--rank-2); }.rank-3 { background:var(--rank-3); }
.el-pagination { margin-top:14px; }
</style>
