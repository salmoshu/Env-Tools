// 只有当前目标的最后一次请求可以更新卡片。切走再切回同一台机器也会失效。
export function latestUsage(fetchUsage, publish) {
  let generation = 0;
  return {
    cancel() { ++generation; },
    async refresh(target) {
      const request = ++generation;
      if (!target.startsWith("ssh:")) return;
      let payload;
      try {
        payload = await fetchUsage(target);
      } catch (error) {
        payload = { error: String(error.message || error) };
      }
      if (generation === request) publish({ target, payload });
    },
  };
}
