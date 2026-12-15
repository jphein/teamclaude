# syntax=docker/dockerfile:1

ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine

ARG VERSION=dev
ARG VCS_REF=unknown
ARG BUILD_DATE
LABEL org.opencontainers.image.title="teamclaude" \
      org.opencontainers.image.description="Multi-account Claude proxy with automatic quota-based rotation" \
      org.opencontainers.image.source="https://github.com/KarpelesLab/teamclaude" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}"

RUN apk add --no-cache tini su-exec

ENV NODE_ENV=production \
    TEAMCLAUDE_DISABLE_AUTOUPDATE=1 \
    TEAMCLAUDE_CONFIG=/data/teamclaude.json \
    TEAMCLAUDE_HOST=0.0.0.0

WORKDIR /app

COPY --chown=root:root package.json LICENSE ./
COPY --chown=root:root --chmod=755 src/ ./src/

RUN ln -s /app/src/index.js /usr/local/bin/teamclaude

COPY --chown=root:root --chmod=755 docker-entrypoint.sh /usr/local/bin/

RUN mkdir -p /data && chown node:node /data

WORKDIR /data

EXPOSE 3456

# Runs as root against a path the service user controls (/data is its). So the config is READ as JSON, never
# require()d: require() of a path that is (or links to) a .js file would run that file as root (security scan 12-11
# F36). It is opened non-blocking (a FIFO cannot hang the check), taken only when it is a regular file, and read from
# that same descriptor until EOF or 64 KiB + 1 (a short read is not EOF): a file past 64 KiB is ignored, not loaded.
# Only a whole-number port is taken from it; anything else keeps 3456.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "const c=process.env.TEAMCLAUDE_CONFIG||'/data/teamclaude.json';let p=3456;try{const fs=require('node:fs');const fd=fs.openSync(c,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK);try{if(fs.fstatSync(fd).isFile()){const b=Buffer.alloc(65537);let n=0,k;while(n<b.length&&(k=fs.readSync(fd,b,n,b.length-n,n))>0)n+=k;if(n<b.length){const v=JSON.parse(b.toString('utf8',0,n))?.proxy?.port;if(Number.isInteger(v)&&v>0&&v<65536)p=v}}}finally{fs.closeSync(fd)}}catch{};fetch('http://127.0.0.1:'+p+'/teamclaude/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["docker-entrypoint.sh", "teamclaude"]
CMD ["server", "--headless"]
