// 仅在一次同步分发内复用遍历结果。退出后释放所有引用，下一帧即使复用对象也重新检查。
let current;
export function shareMessageWalk(root, dispatch) {
  const previous = current;
  current = { root };
  try { return dispatch(); }
  finally { current = previous; }
}

// 保留原先深度优先、逆序访问和 10000 步预算。超宽数组逐项入栈，不能把整个数组
// 展开成函数实参，否则超长会话会在访问第一条之前触发 RangeError。
export function walkValues(root, visit) {
  const scope = current?.root === root ? current : undefined;
  if (scope?.values) {
    for (const item of scope.values) visit(item);
    return;
  }
  const values = scope && [];
  const seen = new Set(), queue = [root];
  let left = 10000;
  while (queue.length && left-- > 0) {
    const value = queue.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    visit(value);
    values?.push(value);
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) continue;
    const keys = Object.keys(value);
    const start = Math.max(0, keys.length - left);
    // 新压入的子节点先被访问，预算外的旧节点无需继续保留。
    const excess = queue.length + keys.length - start - left;
    if (excess > 0) queue.splice(0, excess);
    for (let i = start; i < keys.length; i++) queue.push(value[keys[i]]);
  }
  if (scope) scope.values = values;
}
