# youragentors.com: the public homepage. Plain files behind nginx, no build step.
# Built from the repository root (docker-compose.coolify.yml), so it can take the screen's drawings from web/.
# The unprivileged image runs nginx as a normal user, on port 8080.
FROM nginxinc/nginx-unprivileged:1.27-alpine

COPY site/nginx.conf /etc/nginx/conf.d/default.conf
COPY site/index.html site/site.css site/site.js site/favicon.svg /usr/share/nginx/html/
# The bot and stamps, the same file the screen uses.
COPY web/icons.js /usr/share/nginx/html/icons.js

EXPOSE 8080
