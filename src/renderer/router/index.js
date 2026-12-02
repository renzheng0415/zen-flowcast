import Router from "vue-router";
import Layout from "@/layout";
export const constantRouterMap = [
  {
    path: "/",
    redirect: "/data-review",
    hidden: true,
  },
  {
    path: "/data-review",
    component: Layout,
    hidden: true,
    children: [{ path: "", name: "数据复盘", component: () => import("@/views/dataReview/index"), meta: { noSlide: true, title: "数据复盘" } }],
  },
  {
    path: "/keepalive",
    component: Layout,
    hidden: true,
    children: [{ path: "", name: "视频号长续航", component: () => import("@/views/keepalive/index"), meta: { noSlide: true, title: "视频号长续航" } }],
  },
  {
    path: "/data-stats",
    component: Layout,
    meta: {
      navModule: "dataStats",
      title: "所有账号",
      sidebarLeaf: true,
      affix: true,
    },
    children: [
      {
        path: "",
        name: "账号数据",
        component: () => import("@/views/dataStats/index"),
        meta: { title: "所有账号" },
      },
    ],
  },
  {
    path: "/project-detail",
    component: Layout,
    hidden: true,
    children: [
      {
        path: "",
        name: "项目与规范",
        component: () => import("@/views/projectDetail/index"),
        meta: { noSlide: true, title: "项目与规范" },
      },
    ],
  },
  {
    path: "/video-manager",
    component: Layout,
    hidden: true,
    children: [
      {
        path: "/video-manager",
        name: "视频管理",
        component: () => import("@/views/videoManager/index"),
        meta: { noSlide: true, title: "视频管理" },
      },
    ],
  },
  {
    path: "*",
    component: () => import("@/views/404"),
    hidden: true,
  },
];

const createRouter = () =>
  new Router({
    scrollBehavior: () => ({ y: 0 }),
    routes: constantRouterMap,
  });

export function resetRouter() {
  const newRouter = createRouter();
  router.matcher = newRouter.matcher;
}
const router = createRouter();

export default router;
