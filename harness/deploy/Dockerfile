FROM node:22-bookworm-slim
ARG NEXUS_VERSION=0.8.0
RUN useradd --system --uid 10001 --home-dir /var/lib/nexus-agent --shell /usr/sbin/nologin nexus-agent \
 && install -d -m 0700 -o nexus-agent -g nexus-agent /var/lib/nexus-agent \
 && install -d -m 0755 -o nexus-agent -g nexus-agent /srv/nexus-agent/workspace \
 && install -d -m 0755 /etc/nexus-agent
ADD nexus-agent-${NEXUS_VERSION}-linux-x64.tar.gz /opt/nexus-agent/
RUN ln -s /opt/nexus-agent/nexus-agent-${NEXUS_VERSION}-linux-x64 /opt/nexus-agent/current \
 && chown -R root:root /opt/nexus-agent \
 && chmod -R go-w /opt/nexus-agent
USER nexus-agent
ENV NEXUS_AGENT_HOME=/var/lib/nexus-agent
WORKDIR /var/lib/nexus-agent
EXPOSE 8787
ENTRYPOINT ["node", "--max-old-space-size=2867", "/opt/nexus-agent/current/lib/serve.js"]
CMD ["--workspace", "/srv/nexus-agent/workspace", "--port", "8787"]
