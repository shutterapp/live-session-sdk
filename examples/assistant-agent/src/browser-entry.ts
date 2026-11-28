import { createCaptionMedia } from "@shutter-studio/caption-media/browser-entry";
import { matrixVideo } from "./matrix-video.js";

window.studioMediaSource = createCaptionMedia(matrixVideo());
