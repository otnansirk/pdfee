# Models for "Buat pas foto"

Both run offline inside PDFee (ONNX Runtime, WebAssembly). Nothing is downloaded at runtime.

| File | What | Source | License |
|---|---|---|---|
| `modnet-fp16.onnx` | MODNet portrait matting (person vs. background), fp16 weights | [Xenova/modnet](https://huggingface.co/Xenova/modnet) `onnx/model_fp16.onnx`, from [ZHKKKe/MODNet](https://github.com/ZHKKKe/MODNet) | Apache-2.0 |
| `yunet-2023mar.onnx` | YuNet face detector (face box + eyes, nose, mouth) | [opencv/opencv_zoo](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) `face_detection_yunet_2023mar.onnx` | MIT |

SHA-256:

```
25f165da9bfd30830a575f1f0490f1acd995975cb349bc02f3d79332e1fe5cf6  modnet-fp16.onnx
8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4  yunet-2023mar.onnx
```
