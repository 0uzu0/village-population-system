import { nextTick } from 'vue';

/**
 * 触发浏览器下载 Blob。
 *
 * 注意：不要在 a.click() 后同步 revokeObjectURL(url)。
 * 部分浏览器会延迟读取 blob URL，立即 revoke 会让下载被取消或得到空文件。
 * 这里等一次 DOM 更新后再释放，兼顾可靠性与内存回收。
 */
export async function saveBlobAsDownload(data: Blob | BlobPart, filename: string): Promise<void> {
  const blob = data instanceof Blob ? data : new Blob([data]);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  await nextTick();
  URL.revokeObjectURL(url);
}
