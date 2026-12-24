FROM alpine AS base

FROM base AS builder
WORKDIR /source-code
COPY . .

RUN apk add --update \
  g++ \
  make \
  py3-pip \
  nodejs \
  npm \
  && (apk add --no-cache chromaprint || true) \
  && npm install --ignore-scripts --no-audit --no-fund && npm run build \
  && rm -rf node_modules && npm install --omit=dev --ignore-scripts --no-audit --no-fund \
  && mkdir -p build-output \
  && mv server node_modules config.js index.js package.json public -t build-output \
  && cp -r notice build-output/public/notice


FROM base AS final
WORKDIR /server

RUN apk add --update --no-cache nodejs ffmpeg python3 py3-unicorn \
  && (apk add --no-cache chromaprint || echo "chromaprint apk not found, will use bundled binary")

COPY --from=builder ./source-code/build-output ./
# 咪咕 V005 签名：mg_sign_end 依赖 native 栈残留，须运行 libmgsign.so 真值器（单次整段 emu_start）
COPY --from=builder ./source-code/scripts/migu/libmgsign.so ./server/musicAccount/_migu/libmgsign.so
COPY --from=builder ./source-code/scripts/migu/unicorn_final.py ./server/musicAccount/_migu/unicorn_final.py
COPY --from=builder ./source-code/scripts/migu/v005_native_cli.py ./server/musicAccount/_migu/v005_native_cli.py

VOLUME /server/data
ENV DATA_PATH='/server/data'
# P-1108：每轮换容器会新建本轮 logs-test-* 挂到 /server/logs，
# 默认 LOG_PATH 必须指向它，否则日志落回共享 data/logs、跨轮次混进旧日志（P-1430）
ENV LOG_PATH='/server/logs'

EXPOSE 9527
ENV NODE_ENV='production'
ENV PORT=9527
ENV BIND_IP='0.0.0.0'
# 主事件循环卡死时由独立 worker 自动退出，Docker restart 策略可重启进程
ENV EVENT_LOOP_WATCHDOG_TIMEOUT_MS=120000
HEALTHCHECK --interval=60s --timeout=15s --start-period=40s --retries=3 CMD node -e "fetch('http://127.0.0.1:9527/health',{signal:AbortSignal.timeout(10000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# ENV PROXY_HEADER 'x-real-ip'
# ENV SERVER_NAME 'My Sync Server'
# ENV MAX_SNAPSHOT_NUM '10'
# ENV LIST_ADD_MUSIC_LOCATION_TYPE 'top'
# ENV LX_USER_user1 '123.123'
# ENV LX_USER_user2 '{ "password": "123.456", "maxSnapshotNum": 10, "list.addMusicLocationType": "top" }'
# ENV CONFIG_PATH '/server/data/config.js'
# ENV WEBDAV_URL ''
# ENV WEBDAV_USERNAME ''
# ENV WEBDAV_PASSWORD ''
# ENV SYNC_INTERVAL '60'
# ENV ENABLE_WEBPLAYER_AUTH 'false'
# ENV WEBPLAYER_PASSWORD '123456'
# ENV LOG_PATH '/server/logs'
# ENV DATA_PATH '/server/data'
# ENV PLAYER_ENABLE_AUTH 'true'
# ENV PLAYER_PASSWORD '123.456'

CMD [ "node", "index.js" ]
