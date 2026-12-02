<template>
  <div class="review-page" v-loading="loading">
    <header class="review-header review-hero">
      <div><h1>数据复盘</h1><p>筛选作品，对比各平台的播放、互动与转粉表现。</p></div>
      <div class="review-actions">
        <el-button size="small" @click="load(true)">读取旧统计目录</el-button>
        <el-button size="small" type="primary" @click="load(false)">刷新本机数据</el-button>
      </div>
    </header>
    <section class="review-card review-filters">
      <label>日期<el-date-picker v-model="dates" type="daterange" range-separator="至" start-placeholder="起始日期" end-placeholder="结束日期" value-format="yyyy-MM-dd" size="small" /></label>
      <label>平台<el-select v-model="platform" clearable placeholder="全部平台" size="small"><el-option v-for="item in platforms" :key="item" :value="item" /></el-select></label>
      <label>分组<el-select v-model="group" clearable placeholder="全部分组" size="small"><el-option v-for="item in groups" :key="item" :value="item" /></el-select></label>
      <label>作品<el-input v-model="keyword" size="small" placeholder="按标题搜索" clearable /></label>
    </section>
    <el-alert v-if="!works.length && !loading" title="暂无作品统计。可在账号数据中同步，或读取已有统计目录。" type="info" :closable="false" />
    <review-kpi-cards :summary="report.summary" :platforms="report.platformStats.length" />
    <works-ranking-table :works="report.works" />
    <div class="review-columns">
      <cross-platform-compare :matches="report.matches" />
      <timing-heatmap :buckets="report.timingBuckets" :weekdays="report.weekdays" />
    </div>
    <review-report-panel :markdown="markdown" @export="save" />
  </div>
</template>
<script>
import ReviewKpiCards from './components/ReviewKpiCards.vue';
import WorksRankingTable from './components/WorksRankingTable.vue';
import CrossPlatformCompare from './components/CrossPlatformCompare.vue';
import TimingHeatmap from './components/TimingHeatmap.vue';
import ReviewReportPanel from './components/ReviewReportPanel.vue';
import { getReviewDataset, exportReviewReport } from '@/utils/statsApi';
import { analyzeReviews, buildReviewMarkdown, buildReviewCsv } from '../../../shared/reviewAnalytics';
export default {
  components: { ReviewKpiCards, WorksRankingTable, CrossPlatformCompare, TimingHeatmap, ReviewReportPanel },
  data: () => ({ works: [], dates: [], platform: '', group: '', keyword: '', loading: false }),
  computed: {
    platforms() { return [...new Set(this.works.map((item) => item.platform))].sort(); },
    groups() { return [...new Set(this.works.map((item) => item.group))].sort(); },
    report() {
      return analyzeReviews(this.works, {
        startDate: this.dates?.[0], endDate: this.dates?.[1],
        platforms: this.platform ? [this.platform] : [], groups: this.group ? [this.group] : [], keyword: this.keyword,
      });
    },
    markdown() { return buildReviewMarkdown(this.report); },
  },
  created() { this.load(false); },
  methods: {
    async load(selectDirectory) {
      this.loading = true;
      try {
        const result = await getReviewDataset(selectDirectory);
        if (!result.canceled) { this.works = result.works; this.platform = ''; this.group = ''; }
      } catch (error) { this.$message.error(error.message); }
      finally { this.loading = false; }
    },
    async save(format) {
      try {
        const result = await exportReviewReport(format === 'csv' ? buildReviewCsv(this.report) : this.markdown, format);
        if (!result.canceled) this.$message.success('报告已保存');
      } catch (error) { this.$message.error(error.message); }
    },
  },
};
</script>
<style lang="scss" src="./review-layout.scss"></style>
