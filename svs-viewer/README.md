# SVS 成品标注查看器

在浏览器里打开预处理完成的人声切片，一边试听，一边看这条切片的歌词、音素、音高、时长和音符归属。用于人工检查 SVS 打标流水线的最终标注。

只需要 Python 3.8+（标准库）和一个现代浏览器（Chrome / Edge / Firefox / Safari），不用安装任何依赖。

## 启动

```bash
# 指定数据根目录启动（PROJECT_ROOT 默认是本目录）
python svs-viewer/server.py --dataset-root /path/to/DATASET_ROOT
# 浏览器打开 http://127.0.0.1:8765/
```

| 参数 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `--dataset-root` | `SVS_DATASET_ROOT` | （必填） | 数据根目录：`annotations.json` 和各 `<song_id>/` 目录所在处 |
| `--project-root` | `SVS_PROJECT_ROOT` | `svs-viewer/` | 运行产生的文件放在 `<PROJECT_ROOT>/runtime/`：访问日志 `runtime/logs/viewer.log`、`annotations.json` 索引缓存 `runtime/cache/` |
| `--host` | `SVS_HOST` | `127.0.0.1` | 需要从别的机器访问时用 `0.0.0.0` |
| `--port` | `SVS_PORT` | `8765` | |

数据在远程服务器上时，可以在服务器上启动，再在本机用 SSH 端口转发访问：`ssh -L 8765:127.0.0.1:8765 user@server`，然后本机打开 `http://127.0.0.1:8765/`。

**源数据只读**：服务只用只读方式打开数据根目录下的文件，只返回 `.flac/.wav/.json/.TextGrid` 等标注相关文件，不接受数据根目录之外的路径；如果 `<PROJECT_ROOT>/runtime/` 落在数据根目录里面，服务拒绝启动。

### 没有真实数据时先试用

```bash
python svs-viewer/make_sample_dataset.py          # 生成到 svs-viewer/runtime/sample_dataset
python svs-viewer/server.py --dataset-root svs-viewer/runtime/sample_dataset
```

样例数据是匿名构造的（人声是按音符合成的音调，不是真实演唱），专门包含这些边界情况：SP / AP、SP/AP 上的音高 0、普通字上的音高 0、通过 `pitch2word` 归到 SP 的非零音高、一字多音（转音）、一字三个音素、句尾拖音（音频里尾音唱进了标注的 SP，且音频比标注长）、各层合计时长不一致、两首歌都有 `0_vocal`、缺 TextGrid 的切片、不在 `annotations.json` 里的切片、`annotations.json` 与切片 JSON 不一致、长格式 UTF-8 与短格式 UTF-16 的 TextGrid；另外 item_name 只写切片名、跨歌曲重复，同一 wav_fn 在汇总里出现两次，每个歌曲目录都有歌曲级 `metadata.json`，还有一条只有 JSON、缺音频的切片。

## 数据约定

```
<DATASET_ROOT>/
├── annotations.json            批次级汇总标注（wav_fn 相对于 DATASET_ROOT）
├── <song_id>/
│   ├── 0_vocal.flac  0_vocal.json  0_vocal.TextGrid
│   └── ...
```

- 每个歌曲目录（也支持多层子目录）里按文件主名配对音频、JSON 和 TextGrid；切片用“歌曲 ID + 主名”定位，所以不同歌曲都可以有 `0_vocal`。
- 只有 JSON、没有同名音频和 TextGrid 的文件，只在含有切片字段（`word` / `ph` / `pitch` 等）时才列为切片，所以歌曲级的 `metadata.json` 不会出现在切片列表和上下条导航里（列表里以“另有 metadata.json”注明）；真正缺音频的切片仍会列出并标“无音频”。
- `annotations.json` 可以是条目列表，也可以是以 item_name 为键的对象。**只按 `wav_fn` 里的“歌曲 ID + 切片名”精确匹配**，不按 item_name 匹配（item_name 如 `20_vocal` 会跨歌曲重复）。每条切片的汇总状态是下面四种之一，任何一种都不影响用切片自己的 JSON 试听：

  | 状态 | 含义 |
  |---|---|
  | 已匹配 | 恰好一条 `wav_fn` 指向这条切片；可在右上角切换标注来源并对比字段差异 |
  | 不在 annotations.json | 汇总已完整读取，确认没有指向这条切片的 `wav_fn`（列表里标“不在汇总”） |
  | 无法匹配 | 有多条 `wav_fn` 指向这条切片（列表里标“汇总重复”），不选其中任何一条 |
  | 无法核验 | 没有 `annotations.json`、无法读取（例如 Permission denied）、索引还在建立，或者汇总里有没写 `wav_fn` 的条目而找不到这条切片；列表里不打“不在汇总”标记 |

## 大批次

- 歌曲列表按页加载（每页 200 首，可按歌曲 ID 筛选，筛选在服务端做），展开歌曲时才列出它的切片；上一条 / 下一条由服务端跨歌曲查找。
- `annotations.json` 不在启动时读取。第一次打开切片时在后台流式建立索引，只记录每个条目在文件里的位置，不把条目留在内存里；打开某条切片时再按位置读出那一条。索引缓存在 `<PROJECT_ROOT>/runtime/cache/`，文件大小和修改时间不变时下次启动直接复用。建立期间页面显示“无法核验（索引建立中）”，完成后自动刷新。
- 在本机用与 0819_batch 同规模的构造数据测过：14,244 个歌曲目录、78,342 条、430 MiB 的 `annotations.json`。第一页歌曲 43 ms，展开一首歌 1 ms，首条切片约 0.2 s 显示；索引首次建立 6.2 s（进程峰值内存 195 MiB），之后从缓存读取 0.2 s，按位置取一条 0.3 ms。实际耗时还取决于数据所在磁盘。
- 时间轴：从 0 秒起分别累加 `word_dur`、`ph_dur`、`pitch_dur` 得到各层起止；TextGrid 各层直接用文件里的 xmin / xmax，层名按文件实际显示。

## 界面

- **左侧**：歌曲和切片列表，可筛选；标出缺音频 / JSON / TextGrid、确认不在 `annotations.json` 中或在其中重复的切片。地址栏 `#/<song_id>/<切片名>` 可直接分享或刷新后回到同一条。
- **顶部信息**：音频时长与 `word_dur`、`ph_dur`、`pitch_dur` 合计、TextGrid xmax 并排（括号里是与音频时长之差）；数据结构问题（各数组长度不同、`ph2word` / `pitch2word` 索引越界、文件解析失败）列在下面。顶部标签显示汇总状态（见上表），已匹配时可在右上角切换标注来源，两者字段不同会提示是哪些字段。
- **时间轴**（波形和所有层共用一条切片时间轴，红线是播放头）：
  - 字（`word`）、音素（`ph`）、音符（`pitch`，按音高画成卷帘，标音名、原值和“→所属字”）、时值（`note` 原样标签）、各 TextGrid 层。
  - 音素和音符的颜色与所属字一致，“→字”都直接来自 `ph2word` / `pitch2word`，不按时间推断。所以一个非零音高归到 SP 时，它会以 SP 的灰色画在自己的音高上，并标“→SP”。
  - 音高 0（以及非数值）保留原值，画在卷帘最下方单独一行。
  - 某一层合计时长短于整条时间轴时，后面画斜纹并有虚线，便于看出“标注提前结束”。
  - 音符层默认叠加一条从音频估计的 F0 曲线（浏览器端 YIN，仅供对照，不是标注），可以直接看到转音、滑音和标注区间外仍在发声的尾音。
- **下方**：选中项的详细信息（层、序号、原值、音名 / Hz、`note`、起止、时长、归属的字，以及同一时间段的其他层），和逐字表（每个字下列出归属它的音素和音符）。表格里的任何一项都可以点击试听。

## 操作

| 操作 | 作用 |
|---|---|
| 单击字 / 音素 / 音符 / TextGrid 区间（或表格中的项） | 选中，并只播放这一段 |
| Shift + 单击 | 只选中、不播放 |
| 单击标尺或波形 | 移动播放头（播放中则从那里继续） |
| 空格 | 从播放头播放 / 暂停 |
| Enter | 重播选中项 |
| ← / → | 同一层的上一个 / 下一个，并播放 |
| ↑ / ↓ | 切到上 / 下一层同位置的项（字 → 它的第一个音素 / 音符） |
| L | 循环播放选中项 |
| + / − / 0，Ctrl + 滚轮 | 放大 / 缩小 / 整条适配 |
| [ / ] | 上一条 / 下一条切片 |
| Esc | 取消选中 |

速度 1× 时用 Web Audio 播放解码后的音频，选中段按采样精确起止、无缝循环；0.75× / 0.5× / 0.25× 用浏览器的变速不变调播放，结束点每帧检查一次（误差约 16 ms）。

## 测试

```bash
python -m unittest discover -s svs-viewer/tests
```

测试会在临时目录生成样例数据，检查分页、metadata.json 不算切片、跨歌曲上下条、按歌曲 ID + 切片名匹配（同名 item_name 不串歌）、重复 wav_fn 判为无法匹配、汇总不可读 / 不存在 / 有无 wav_fn 条目时判为无法核验、流式索引与 json 解析结果一致、索引缓存复用、原值保留、两种 TextGrid 格式、音频分段请求、路径越界拒绝，以及访问后数据目录内的文件没有任何变化。
