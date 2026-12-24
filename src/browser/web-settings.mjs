// 后台获取本机的公开费率快照。旧请求完成时只更新匹配版本，保留最新开关。
export function webSettings(effects, ready = Promise.resolve()) {
  let current, pending, cached, disposed = false;
  async function load(version) {
    try {
      await ready;
      if (disposed || current.tokenPriceVersion !== version) return;
      const response = await fetch('/oc/prices/' + version, { priority: 'low' });
      if (!response.ok) return;
      const prices = await response.json();
      if (disposed || current.tokenPriceVersion !== version || !prices?.rates) return;
      cached = { version, prices };
      effects.update({ ...current, tokenPrices: prices });
    } catch {
      // 价格不可用时仍显示 Token 数量，下一次设置广播或重连可重试。
    } finally {
      if (pending === version) pending = undefined;
    }
  }
  return {
    update(value) {
      current = value;
      const version = value.tokenPriceVersion;
      if (version && cached?.version === version) {
        effects.update({ ...value, tokenPrices: cached.prices });
        return;
      }
      effects.update(value);
      if (typeof version === 'string' && /^[a-f0-9]{64}$/.test(version) && pending !== version) {
        pending = version;
        void load(version);
      }
    },
    dispose() { disposed = true; }
  };
}
