# 从仓库根构建：docker build -f scripts/channel-site/Dockerfile .
FROM nginxinc/nginx-unprivileged:1.28-alpine

# 站点数据和运行配置由部署方分别只读挂载；未挂载时不暴露镜像欢迎页。
USER root
RUN rm /etc/nginx/conf.d/default.conf
USER nginx

EXPOSE 8080
