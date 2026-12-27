# SPlayer 的 iOS 音频补丁

上游为 [AudioStreaming](https://github.com/dimitris-c/AudioStreaming)，固定在 `4b8bae96c2e624aa64f6e0ac361ee76a3374a641`。原始 MIT 许可保留在 `LICENSE`。

## 本地差异

- 流式 FLAC 从 STREAMINFO 获取采样数，从 SEEKTABLE 读取最多 4096 个定位点。跳转时先定位，再按输出采样率丢弃差额帧，临时缓冲最多 4096 帧。缺少定位表时从头解码到目标。
- 完整的本地文件、下载和缓存使用系统 ExtAudioFile 解码，按源采样率跳转。系统无法打开的文件沿用流解析路径。网络流结束时依次排空解析器和转换器，AAC 有有效包表时去除编码填充。
- 无缝接续只接受一个本地预读项。队列使用入队标识区分重复文件。取消只裁掉尚未播放的预读帧。当前曲和下一曲可共享同一次渲染回调，进度和混音按各自的帧范围结算。
- CUE 分轨按源采样率换算起止帧，进度和跳转均相对于本轨起点。预读同一文件的下一轨时使用新的区间和入队标识。解码到本轨末尾后不把后续音频交给本轨。
- 交叉过渡在工作队列预读下一曲，渲染时按当前曲实际剩余帧数混合，接手后从已消耗的帧继续。暂停、跳转和取消沿用原有队列逻辑。
- iOS AutoMix 用当前曲结尾与下一曲开头各最多 12 秒的音频估计节拍、相位和响度，网络流只从已经解码到结尾的缓冲区取样。对拍后分段交接低频。变速、升降调或没有合适的对拍点时，由用户的回退选项决定是否改用交叉过渡。
- 每个连续解码区间都有独立标识，跳转后更换。分离工作队列从环形缓冲按最多 8192 帧的小块取样。实际输出仅使用代次和位置匹配的结果，不等待推理。分离模型和安装逻辑在 native-audio 插件内。

## 验证

从仓库根目录运行以下命令。续播测试使用合成信号并覆盖环形回绕、同 URL、流式分包、FLAC 尾帧、AAC 填充、暂停、跳转、采样率转换和 CUE 边界。过渡测试另覆盖相位对齐、流式尾部、回退、跨块立体声混合及接手位置。

```sh
swift test --package-path src-tauri/vendor/AudioStreaming --filter 'ContinuationTests|TransitionTests'
swiftc src-tauri/vendor/AudioStreaming/AudioStreaming/Streaming/AudioPlayer/Processors/FlacSeekTable.swift scripts/ios-seek-tests/main.swift -o /tmp/splayer-seek-tests
/tmp/splayer-seek-tests
bash scripts/ios-vocal/check.sh
```

跳转工具可另传一份至少 200 秒的 FLAC 文件。人声模型和设备分档的检查步骤见 [iOS 人声分离](../../../scripts/ios-vocal/README.md)。
