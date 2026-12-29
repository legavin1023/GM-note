// Kept independent of Vue globals so lifecycle/race behavior can be tested.
export function privateImageOptions(reader) {
  return {
    name: "PrivateImage",
    inheritAttrs: false,
    props: { src: { type: String, default: "" } },
    emits: ["error", "load"],
    data: () => ({ imageUrl: undefined, imageError: "" }),
    computed: {
      imageAttrs() {
        const attrs = { ...this.$attrs };
        // srcset could bypass the authenticated source. Callers use src only.
        delete attrs.srcset;
        delete attrs.sizes;
        attrs.loading = attrs.loading || "lazy";
        attrs.decoding = attrs.decoding || "async";
        return attrs;
      },
    },
    created() {
      this.imageSequence = 0;
      this.imageActive = false;
      this.imageStopped = false;
    },
    mounted() {
      this.imageUnsubscribe = reader.subscribe(() => {
        this.imageUrl = undefined;
        // Do not call Supabase while inside onAuthStateChange's callback lock.
        queueMicrotask(() => {
          if (!this.imageStopped) this.loadPrivateImage();
        });
      });
      if (
        this.$attrs.loading !== "eager" &&
        typeof IntersectionObserver !== "undefined"
      ) {
        this.imageObserver = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
              this.imageObserver.disconnect();
              this.imageActive = true;
              this.loadPrivateImage();
            }
          },
          { rootMargin: "200px" }
        );
        this.imageObserver.observe(this.$el);
      } else {
        this.imageActive = true;
        this.loadPrivateImage();
      }
    },
    beforeUnmount() {
      this.imageStopped = true;
      this.imageSequence++;
      this.imageUnsubscribe?.();
      this.imageObserver?.disconnect();
      this.imageLease?.release();
    },
    watch: {
      src() {
        this.loadPrivateImage();
      },
    },
    methods: {
      async loadPrivateImage() {
        const sequence = ++this.imageSequence;
        this.imageUrl = undefined;
        this.imageError = "";
        this.imageLease?.release();
        this.imageLease = null;
        if (!this.imageActive || this.imageStopped || !this.src) return;
        try {
          const lease = reader.acquire(this.src);
          this.imageLease = lease;
          const url = await lease.promise;
          if (sequence === this.imageSequence && !this.imageStopped)
            this.imageUrl = url;
        } catch (error) {
          if (
            sequence !== this.imageSequence ||
            this.imageStopped ||
            error.name === "AbortError"
          )
            return;
          this.imageError =
            "이미지를 볼 수 없습니다. 권한과 등록 상태를 확인해 주세요.";
          // Preserve existing local-avatar fallbacks and initials on the parent.
          this.$emit("error", { target: this.$el, type: "error" });
        }
      },
    },
  };
}
