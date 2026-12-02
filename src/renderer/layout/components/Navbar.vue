<template>
  <div class="navbar-header-fixed">
    <div class="top-right">
      <div class="brand-lockup">
        <img src="@/assets/icon.png" width="30" height="30" alt="" />
        <span>Zen FlowCast</span>
      </div>
      <el-menu
        class="main-nav flex1"
        :default-active="activeIndex"
        mode="horizontal"
        @select="selectFn"
      >
        <el-menu-item index="/data-stats">账号数据</el-menu-item>
        <el-menu-item index="/data-review">数据复盘</el-menu-item>
        <el-menu-item index="/video-manager">视频管理</el-menu-item>
        <el-menu-item :index="mediaMenuItemIndex">媒体平台管理</el-menu-item>
        <el-menu-item index="/keepalive">长续航</el-menu-item>
        <el-menu-item index="/project-detail">项目与规范</el-menu-item>
      </el-menu>
      <div class="account-actions">
        <el-dropdown trigger="click" @command="selectTheme">
          <el-button size="small" :aria-label="`主题：${themeOptions[theme]}`">
            {{ themeOptions[theme] }}<i class="el-icon-arrow-down el-icon--right" aria-hidden="true"></i>
          </el-button>
          <el-dropdown-menu slot="dropdown">
            <el-dropdown-item
              v-for="(label, value) in themeOptions"
              :key="value"
              :command="value"
            >
              <i v-if="theme === value" class="el-icon-check" aria-hidden="true"></i>
              {{ label }}
            </el-dropdown-item>
          </el-dropdown-menu>
        </el-dropdown>
        <el-button type="primary" size="small" @click="showDialog = true">
          添加媒体账号
        </el-button>
      </div>
    </div>
    <el-dialog
      :visible.sync="showDialog"
      title="添加媒体账号"
      width="560px"
      append-to-body
      :close-on-click-modal="false"
      :close-on-press-escape="false"
      custom-class="add-account-dialog"
    >
      <el-form ref="form" :model="pushData" label-width="88px">
        <el-form-item label="分组">
          <el-select
            ref="groupSelect"
            v-model="pushData.phone"
            filterable
            allow-create
            default-first-option
            clearable
            placeholder="选择已有分组，或输入后回车新增"
            no-data-text="输入分组名称后回车新增"
            style="width: 100%"
          >
            <el-option
              v-for="name in groupOptions"
              :key="name"
              :label="name"
              :value="name"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="账号名称">
          <el-input
            v-model="pushData.accountName"
            placeholder="选填，默认与分组同名"
            maxlength="50"
          />
          <div class="tips-content" style="margin-top: 4px">
            同一分组可添加多个同平台账号（用不同账号名称区分）；同一平台账号在多个分组请保持名称一致，登录态自动共享、不会互相挤掉线。
          </div>
        </el-form-item>
        <el-form-item label="平台">
          <el-select v-model="pushData.pt" placeholder="请选择平台">
            <el-option
              v-for="item in platformOptions"
              :key="item.key"
              :value="item.key"
              :label="item.key"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="说明">
          <div class="tips-content">
            新增账号后，建议先到对应平台上传页走一遍流程并取消上传，部分平台会有新手引导需要手动关闭。
          </div>
          <div v-if="isXhsPlatform" class="tips-content tips-danger">
            小红书风控严格，请谨慎使用小红书自动发布，容易封号。只是管理账号、手动发布暂未发现异常。
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showDialog = false">取消</el-button>
        <el-button type="primary" @click="addAccount">新增</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script>
import { useAppStore } from "@/store/app";
import dataRequest from "@/utils/dataRequest";
import ptConfig from "@/utils/configUrl";
import { usePermissionStore } from "@/store/permission";
import {
  deriveAccountKeyFromName,
  recordAccountNameOf,
} from "../../../shared/accountIdentity.js";

const MEDIA_MENU_NO_ACCOUNT = "__media_no_account__";
const THEME_STORAGE_KEY = "zen-flowcast.theme";
const THEME_OPTIONS = Object.freeze({ system: "跟随系统", light: "浅色", dark: "深色" });

export default {
  name: "Navbar",
  data() {
    return {
      activeIndex: "/",
      theme: document.documentElement.getAttribute("data-theme") || "system",
      themeOptions: THEME_OPTIONS,
      getAccoutIndex: "",
      ptConfig,
      showDialog: false,
      groupOptions: [],
      pushData: {
        phone: "",
        accountName: "",
        pt: "",
        url: "",
      },
    };
  },
  computed: {
    mediaMenuItemIndex() {
      return this.getAccoutIndex || MEDIA_MENU_NO_ACCOUNT;
    },
    // 是否选中了小红书平台
    isXhsPlatform() {
      return String(this.pushData.pt || "").trim() === "小红书";
    },
    platformOptions() {
      return Object.keys(this.ptConfig).map((key) => ({ key }));
    },
  },
  created() {
    this.refreshAccountMenuIndex();
    this.syncActiveIndexToCurrentRoute();
    this.applyIsRouteFromPath(this.$route.path);
  },
  watch: {
    "$route.path"(path) {
      this.applyIsRouteFromPath(path);
      this.syncActiveIndexToCurrentRoute();
    },
    showDialog(open) {
      if (open) {
        this.refreshGroupOptions();
        this.pushData.accountName = "";
      }
    },
  },
  methods: {
    applyTheme() {
      if (this.theme === "system") {
        document.documentElement.removeAttribute("data-theme");
      } else {
        document.documentElement.setAttribute("data-theme", this.theme);
      }
    },
    selectTheme(theme) {
      this.theme = theme;
      this.applyTheme();
      try {
        localStorage.setItem(THEME_STORAGE_KEY, theme);
      } catch (error) {
        // The active theme remains available when storage is disabled.
      }
    },
    refreshGroupOptions() {
      try {
        const tree = JSON.parse(localStorage.getItem("accountTree") || "{}");
        this.groupOptions = Object.keys(tree).filter(Boolean);
      } catch (e) {
        this.groupOptions = [];
      }
    },
    refreshAccountMenuIndex() {
      const hit = this.$router
        .getRoutes()
        .find(
          (r) =>
            typeof r.path === "string" && r.path.startsWith("/accountManager")
        );
      this.getAccoutIndex = hit ? hit.path : "";
    },
    applyIsRouteFromPath(pathStr) {
      const parts = (pathStr || "").split("/").filter(Boolean);
      if (parts.length === 0) {
        useAppStore().setData("isRoute", "/");
        return;
      }
      if (parts[0] === "accountManager") {
        useAppStore().setData("isRoute", "accountManager");
        return;
      }
      if (parts[0] === "data-stats") {
        useAppStore().setData("isRoute", "dataStats");
        return;
      }
      useAppStore().setData("isRoute", "/");
    },
    syncActiveIndexToCurrentRoute() {
      const p = this.$route.path;
      if (p === "/") {
        this.activeIndex = "/";
      } else if (p.startsWith("/data-stats")) {
        this.activeIndex = "/data-stats";
      } else if (p.startsWith("/accountManager") && this.getAccoutIndex) {
        this.activeIndex = this.getAccoutIndex;
      } else {
        this.activeIndex = p;
      }
    },
    selectFn(index) {
      if (index === MEDIA_MENU_NO_ACCOUNT) {
        this.showDialog = true;
        this.syncActiveIndexToCurrentRoute();
        return;
      }
      this.activeIndex = index;
      if (index !== this.$route.path) {
        this.$router.push(index).catch(() => {});
      }
      this.applyIsRouteFromPath(index);
    },
    /**
     * 新增账号（新分组模型）：
     *   - 分组只是容器，同一分组可加多个同平台账号；
     *   - accountKey（= 账号名清洗值）是登录主键，同一平台账号跨分组同名
     *     即共享登录态（一份登录、一个出口 IP，不会互相挤掉线）；
     *   - phone 字段继续按 "分组-账号名"（同名不带后缀）写入，兼容旧版本/CLI。
     */
    addAccount() {
      const typed =
        this.$refs.groupSelect && this.$refs.groupSelect.query
          ? String(this.$refs.groupSelect.query).trim()
          : "";
      const group = String(this.pushData.phone || "").trim() || typed;
      if (!group) {
        this.$message.warning("请选择或输入分组名称");
        return;
      }
      if (!this.pushData.pt) {
        this.$message.warning("请选择平台");
        return;
      }
      const accountName =
        String(this.pushData.accountName || "").trim() || group;
      const accountKey = deriveAccountKeyFromName(accountName) || group;
      const pt = this.pushData.pt;

      const tree = this.readAccountTree();
      let duplicate = null;
      let sharedLoginGroup = "";
      Object.keys(tree).forEach((groupName) => {
        ((tree[groupName] && tree[groupName].children) || []).forEach(
          (child) => {
            const meta = (child && child.meta) || {};
            if (String(meta.pt || "") !== pt) return;
            const sameAccount = recordAccountNameOf(meta) === accountName;
            if (groupName === group && sameAccount) {
              duplicate = meta;
              return;
            }
            if (groupName !== group && sameAccount && !sharedLoginGroup) {
              sharedLoginGroup = groupName;
            }
          }
        );
      });
      if (duplicate) {
        this.$message.warning(
          `该分组下已存在同名账号「${accountName}」的 ${pt}，请更换账号名称`
        );
        return;
      }

      const doAdd = () => {
        dataRequest({
          type: "add",
          fileName: "account",
          item: {
            phone: accountName === group ? group : `${group}-${accountName}`,
            group,
            accountName,
            accountKey,
            pt,
            url: this.ptConfig[pt].index,
          },
        }).then(() => {
          if (sharedLoginGroup) {
            this.$message({
              type: "success",
              message: `添加成功！该账号已在分组「${sharedLoginGroup}」添加过，两个分组共享同一份登录态`,
              duration: 6000,
            });
          } else {
            this.$message({
              type: "success",
              message: "添加成功!",
            });
          }

          this.showDialog = false;
          this.pushData = {
            phone: "",
            accountName: "",
            pt: "",
            url: "",
          };

          usePermissionStore()
            .GenerateRoutes()
            .then(() => {
              setTimeout(() => {
                this.refreshAccountMenuIndex();
                const accountRoutes = this.$router
                  .getRoutes()
                  .filter(
                    (route) =>
                      typeof route.path === "string" &&
                      route.path.startsWith("/accountManager")
                  );
                if (accountRoutes.length > 0) {
                  const targetPath = accountRoutes[0].path;
                  if (this.$route.path !== targetPath) {
                    this.$router.push(targetPath);
                  }
                  this.applyIsRouteFromPath(targetPath);
                  if (this.getAccoutIndex) {
                    this.activeIndex = this.getAccoutIndex;
                  }
                }
              }, 200);
            });
        });
      };

      if (sharedLoginGroup) {
        this.$confirm(
          `平台账号「${accountName}」已在分组「${sharedLoginGroup}」添加过。继续添加将共享同一份登录态与代理出口（不会互相挤掉线），是否继续？`,
          "共享登录态提示",
          {
            confirmButtonText: "继续添加",
            cancelButtonText: "取消",
            type: "info",
          }
        )
          .then(doAdd)
          .catch(() => {});
        return;
      }
      doAdd();
    },
    readAccountTree() {
      try {
        return JSON.parse(localStorage.getItem("accountTree") || "{}") || {};
      } catch (e) {
        return {};
      }
    },
  },
};
</script>

<style lang="scss" scoped>
@import "@/styles/variables.scss";

.navbar-header-fixed {
  display: flex;
  width: 100%;
  min-height: $shellHeaderHeight;
  border-bottom: 1px solid $borderColor;
  background: var(--shell-surface);
  flex-shrink: 0;
  z-index: 1002;
}

.top-right {
  display: flex;
  align-items: center;
  gap: 16px;
  width: 100%;
  padding: 0 20px;
}

.brand-lockup {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-shrink: 0;
  color: var(--ink);
  font-size: 17px;
  font-weight: 700;
  letter-spacing: -0.035em;
  white-space: nowrap;
}

.main-nav.el-menu--horizontal {
  display: flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  border: 0;
  background: transparent;

  ::v-deep .el-menu-item {
    position: relative;
    height: 38px;
    padding: 0 12px;
    border: 0;
    border-radius: 8px;
    color: var(--ink-2);
    font-weight: 500;
    line-height: 38px;
    white-space: nowrap;

    &:hover,
    &:focus {
      color: var(--accent-ink);
      background-color: var(--bg-muted);
    }

    &.is-active {
      color: var(--accent-ink);
      background-color: var(--pink-wash);
      font-weight: 600;

      &::after {
        position: absolute;
        right: 12px;
        bottom: 2px;
        left: 12px;
        height: 2px;
        border-radius: 2px;
        background: var(--brand-gradient);
        content: "";
      }
    }
  }
}

.account-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.tips-content {
  color: var(--ink-2);
  font-size: 13px;
  line-height: 1.6;
  padding: 10px 12px;
  background-color: var(--bg-muted);
  border-radius: 6px;

  & + .tips-content {
    margin-top: 8px;
  }
}

.tips-danger {
  color: var(--danger-ink);
  background-color: var(--danger-wash);
}

@media (max-width: 1060px) {
  .top-right {
    gap: 10px;
    padding: 0 14px;
  }

  .main-nav.el-menu--horizontal ::v-deep .el-menu-item {
    padding: 0 8px;
  }
}
</style>
