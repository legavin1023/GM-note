<template>
  <img
    v-bind="imageAttrs"
    :src="imageUrl"
    :title="imageError || imageAttrs.title"
    :aria-busy="Boolean(src && !imageUrl && !imageError)"
    :data-image-error="imageError ? 'true' : undefined"
    @error="handleImageError($event)"
    @load="$emit('load', $event)"
  />
</template>

<script>
import { privateImageOptions } from "./privateImageOptions.mjs";
import { privateImages } from "../services/privateImages";
export default privateImageOptions(privateImages);
</script>
