import { PUSH_SCOPE, PUSH_SCRIPT, ROOT_ICONS } from './channel-docker-files.mjs';

const MAX_RELAY_IDS = 20;
const BUILD_ID = '[1-9][0-9]*';
const ICON_PATH = ROOT_ICONS.map((name) => name.replaceAll('.', '\\.')).join('|');
const ASSET_PATH = String.raw`(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|mjs|css|json|png|apng|svg|ico|jpe?g|webp|gif|avif|woff2?|ttf|otf|wasm)`;
const IMMUTABLE = 'public, max-age=31536000, immutable';

function shellLocation(location, file, mime) {
  return `    location ${location} {
        disable_symlinks on from=$document_root/current;
        ${mime ? `types {}\n        default_type ${mime};\n        ` : ''}add_header Cache-Control "no-cache" always;
        try_files /current/shell/${file} =404;
    }`;
}

function relayLocation(id, upstreamPath, websocket) {
  const path = `/relay/${id}${upstreamPath}`;
  return `    location = ${path} {
        if ($args != "") { return 400; }
        if ($request_uri !~ "^${path}(?:[?]|$)") { return 404; }
        set $relay air-relay-${id}:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade ${websocket ? '$http_upgrade' : '""'};
        proxy_set_header Connection ${websocket ? 'upgrade' : '""'};
        proxy_buffering off;
        proxy_connect_timeout 3s;
        proxy_send_timeout ${websocket ? '75s' : '5s'};
        proxy_read_timeout ${websocket ? '75s' : '5s'};
        proxy_pass http://$relay${upstreamPath};
    }`;
}

export function channelNginx(relayIds) {
  if (!Array.isArray(relayIds) || relayIds.length > MAX_RELAY_IDS) {
    throw new TypeError(`Relay 构建号必须是最多 ${MAX_RELAY_IDS} 项的数组`);
  }
  const ids = new Set();
  for (const id of relayIds) {
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id)) {
      throw new TypeError('Relay 构建号必须是唯一的正安全整数');
    }
    ids.add(id);
  }

  const shell = [
    shellLocation('= /app', 'index.html'),
    shellLocation('/app/', 'index.html'),
    shellLocation('= /sw.js', 'sw.js', 'application/javascript'),
    shellLocation('= /manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json'),
    ...ROOT_ICONS.map((name) => shellLocation(`= /${name}`, name)),
  ];
  const relays = [...ids].sort((a, b) => a - b).flatMap((id) => [
    relayLocation(id, '/', true),
    relayLocation(id, '/health', false),
  ]);
  // 变量上游留到请求时解析，确保历史实例失联时仍能校验和加载配置。
  return String.raw`server {
    listen 8080;
    server_name _;

    root /srv/air;
    autoindex off;
    absolute_redirect off;
    server_tokens off;
    disable_symlinks on from=$document_root;
    open_file_cache off;
    resolver 127.0.0.11 valid=5s ipv6=off;
    resolver_timeout 3s;

    include /etc/nginx/mime.types;
    types { application/javascript mjs; }
    default_type application/octet-stream;

    location = / {
        return 307 /app$is_args$args;
    }

    # 只开放固定入口，允许它们跟随挂载卷内的 current 指针。
${shell.join('\n\n')}

    location ^~ /_air_media/ {
        access_log off;
        add_header Cache-Control "no-store" always;
        return 404;
    }

    location = ${PUSH_SCOPE.slice(0, -1)} { return 404; }
    location ^~ ${PUSH_SCOPE} { return 404; }

    location = /${PUSH_SCRIPT} {
        disable_symlinks on from=$document_root/current;
        types {}
        default_type application/javascript;
        add_header Cache-Control "no-cache" always;
        add_header Service-Worker-Allowed "${PUSH_SCOPE}";
        try_files /current/shell/${PUSH_SCRIPT} @air_push_missing;
    }

    location @air_push_missing {
        # 命名位置仍保留 .js 扩展名，清空继承的 MIME 映射后才会采用纯文本类型。
        types {}
        default_type text/plain;
        add_header Cache-Control "no-cache" always;
        return 404 "Not Found\n";
    }

    location = /releases/catalog.json {
        disable_symlinks on from=$document_root/current;
        add_header Cache-Control "no-store" always;
        try_files /current/catalog.json =404;
    }

    # 正则优先于 /app/，避免把隐蔽路径和源码图当成应用导航。
    location ~ (^|/)\. { return 404; }
    location ~* \.map(?:/|$) { return 404; }

    location ~ ^/versions/${BUILD_ID}/index\.html$ {
        add_header Cache-Control "no-cache" always;
        try_files $uri =404;
    }

    location ~ ^/versions/${BUILD_ID}/(?:index\.json|${ICON_PATH}|startup/(?:light|dark)-[0-9]+x[0-9]+\.png|assets/${ASSET_PATH})$ {
        try_files $uri =404;
        add_header Cache-Control "${IMMUTABLE}";
    }

    location ~ ^/(?:assets/${ASSET_PATH}|startup/(?:light|dark)-[0-9]+x[0-9]+\.png)$ {
        try_files $uri =404;
        add_header Cache-Control "${IMMUTABLE}";
    }

${relays.length ? `${relays.join('\n\n')}\n\n` : ''}    location / { return 404; }
}
`;
}
