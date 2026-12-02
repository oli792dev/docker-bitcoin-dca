FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
RUN sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && install -d -o _apt /app/sources/debian \
    && dpkg-query -W -f='${source:Package}=${source:Version}\n' | sort -u > /app/sources/debian-packages.txt \
    && cd /app/sources/debian \
    && xargs apt-get source --download-only --only-source < ../debian-packages.txt \
    && test "$(find . -name '*.dsc' | wc -l)" -eq "$(wc -l < ../debian-packages.txt)" \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir requests==2.34.2 cryptography==50.0.2
RUN python -c 'from cryptography.hazmat.backends.openssl.backend import backend; assert backend.openssl_version_text().split()[1] == "4.0.3"'
RUN python -m pip download --no-cache-dir --no-deps --no-binary=:all: --dest /app/sources/python \
    "certifi==$(python -c 'from importlib.metadata import version; print(version("certifi"))')"
COPY app/ ./app/
COPY LICENSE ./LICENSE
COPY licenses/ ./licenses/
HEALTHCHECK --interval=300s --timeout=5s --start-period=90s --retries=3 CMD ["python", "-m", "app.core.healthcheck"]
CMD ["python", "-u", "-m", "app"]

