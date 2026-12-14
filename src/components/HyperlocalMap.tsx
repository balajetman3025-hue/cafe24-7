import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { ExternalLink, Layers, MapPin, Navigation } from 'lucide-react';

export interface MapPoint {
  lat: number;
  lng: number;
  label?: string;
}

interface HyperlocalMapProps {
  shopPoint?: MapPoint | null;
  customerPoint?: MapPoint | null;
  driverPoint?: MapPoint | null;
  etaMins?: number | null;
  interactivePick?: boolean;
  onPickLocation?: (lat: number, lng: number) => void;
  heightClass?: string;
  navigationTarget?: MapPoint | null;
  trackingActive?: boolean;
}

type TileStyle = 'street' | 'satellite' | 'dark';

const TILE_LAYERS: Record<TileStyle, { url: string; attribution: string; label: string }> = {
  street: {
    url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    label: 'Street',
  },
  satellite: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri',
    label: 'Satellite',
  },
  dark: {
    url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    label: 'Dark',
  },
};

declare global {
  interface Window {
    mapkit?: {
      init: (opts: { authorizationCallback: (done: (token: string) => void) => void }) => void;
      Map: new (
        el: HTMLElement,
        opts?: { center?: unknown; showsZoomControl?: boolean; showsCompass?: string; colorScheme?: string }
      ) => {
        destroy?: () => void;
        addAnnotations: (items: unknown[]) => void;
        addOverlays: (items: unknown[]) => void;
        showItems: (items: unknown[], opts?: { animate?: boolean }) => void;
      };
      Coordinate: new (lat: number, lng: number) => unknown;
      MarkerAnnotation: new (coord: unknown, opts?: { color?: string; title?: string; glyphText?: string }) => unknown;
      PolylineOverlay: new (coords: unknown[], opts?: { style?: unknown }) => unknown;
      Style: new (opts: { lineWidth?: number; strokeColor?: string; strokeOpacity?: number }) => unknown;
    };
  }
}

export function calcKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 100) / 100;
}

export function buildAppleMapsUrl(target: MapPoint, origin?: MapPoint | null): string {
  if (origin) {
    return `https://maps.apple.com/?saddr=${origin.lat},${origin.lng}&daddr=${target.lat},${target.lng}&dirflg=d`;
  }
  const q = target.label ? `&q=${encodeURIComponent(target.label)}` : '';
  return `https://maps.apple.com/?daddr=${target.lat},${target.lng}&dirflg=d${q}`;
}

export function buildGoogleMapsUrl(target: MapPoint, origin?: MapPoint | null): string {
  const base = `https://www.google.com/maps/dir/?api=1&destination=${target.lat},${target.lng}&travelmode=driving`;
  return origin ? `${base}&origin=${origin.lat},${origin.lng}` : base;
}

function makePinIcon(bg: string, border: string, label: string, pulse = false): L.DivIcon {
  return L.divIcon({
    className: 'cafe247-map-pin',
    html: `<div style="position:relative;display:flex;align-items:center;justify-content:center;">
      ${
        pulse
          ? `<span style="position:absolute;width:36px;height:36px;border-radius:9999px;background:${bg};opacity:0.28;animation:ping 1.6s cubic-bezier(0,0,0.2,1) infinite;"></span>`
          : ''
      }
      <div style="min-width:28px;height:28px;padding:0 7px;border-radius:9999px;background:${bg};border:2.5px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,0.28);color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;white-space:nowrap;font-family:system-ui,sans-serif;">
        ${label}
      </div>
    </div>`,
    iconSize: [32, 32],
    iconAnchor: [16, 16],
  });
}

function loadAppleMapKitScript(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('No window'));
  if (window.mapkit) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-apple-mapkit="true"]');
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('Failed to load Apple MapKit JS')));
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://cdn.apple-mapkit.com/mk/5.x.x/mapkit.js';
    script.crossOrigin = 'anonymous';
    script.dataset.appleMapkit = 'true';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Apple MapKit JS'));
    document.head.appendChild(script);
  });
}

export function HyperlocalMap({
  shopPoint,
  customerPoint,
  driverPoint,
  etaMins,
  interactivePick = false,
  onPickLocation,
  heightClass = 'h-64',
  navigationTarget,
  trackingActive = false,
}: HyperlocalMapProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const appleContainerRef = useRef<HTMLDivElement | null>(null);
  const leafletMapRef = useRef<L.Map | null>(null);
  const tileLayerRef = useRef<L.TileLayer | null>(null);
  const overlayLayerRef = useRef<L.LayerGroup | null>(null);
  const onPickRef = useRef(onPickLocation);
  const interactivePickRef = useRef(interactivePick);

  const [tileStyle, setTileStyle] = useState<TileStyle>('street');
  const [routeCoords, setRouteCoords] = useState<[number, number][] | null>(null);
  const [routeStats, setRouteStats] = useState<{ km: number; mins: number } | null>(null);

  const appleToken = useMemo(() => {
    const envToken = (import.meta.env.VITE_APPLE_MAPS_TOKEN as string | undefined)?.trim() || '';
    if (envToken) return envToken;
    try {
      return window.localStorage.getItem('cafe247_apple_maps_token')?.trim() || '';
    } catch {
      return '';
    }
  }, []);

  const [useAppleEmbedded, setUseAppleEmbedded] = useState<boolean>(Boolean(appleToken));
  const [appleError, setAppleError] = useState<string | null>(null);

  useEffect(() => {
    onPickRef.current = onPickLocation;
    interactivePickRef.current = interactivePick;
  }, [onPickLocation, interactivePick]);

  const navDest = navigationTarget ?? customerPoint ?? shopPoint ?? null;
  const navOrigin = driverPoint ?? shopPoint ?? null;

  const fallbackDistanceKm =
    driverPoint && customerPoint
      ? calcKm(driverPoint.lat, driverPoint.lng, customerPoint.lat, customerPoint.lng)
      : shopPoint && customerPoint
      ? calcKm(shopPoint.lat, shopPoint.lng, customerPoint.lat, customerPoint.lng)
      : null;

  // Fetch road route from OSRM
  const routeKey = [shopPoint, driverPoint, customerPoint]
    .filter(Boolean)
    .map((p) => `${p!.lat.toFixed(5)},${p!.lng.toFixed(5)}`)
    .join('|');

  useEffect(() => {
    const waypoints: MapPoint[] = [];
    if (shopPoint && driverPoint && customerPoint) {
      waypoints.push(shopPoint, driverPoint, customerPoint);
    } else if (driverPoint && customerPoint) {
      waypoints.push(driverPoint, customerPoint);
    } else if (shopPoint && customerPoint) {
      waypoints.push(shopPoint, customerPoint);
    }

    if (waypoints.length < 2) {
      setRouteCoords(null);
      setRouteStats(null);
      return;
    }

    let cancelled = false;
    const coordStr = waypoints.map((p) => `${p.lng},${p.lat}`).join(';');
    fetch(`https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.routes?.[0]?.geometry?.coordinates) return;
        const route = data.routes[0];
        const latLngs = (route.geometry.coordinates as [number, number][]).map(
          ([lng, lat]) => [lat, lng] as [number, number]
        );
        setRouteCoords(latLngs);
        setRouteStats({
          km: Math.round((route.distance / 1000) * 100) / 100,
          mins: Math.max(1, Math.round(route.duration / 60)),
        });
      })
      .catch(() => {
        if (!cancelled) {
          setRouteCoords(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [routeKey]);

  // Initialize Leaflet Map
  useEffect(() => {
    if (useAppleEmbedded && appleToken) return;
    const container = mapContainerRef.current;
    if (!container) return;

    const initialCenter: [number, number] = driverPoint
      ? [driverPoint.lat, driverPoint.lng]
      : customerPoint
      ? [customerPoint.lat, customerPoint.lng]
      : shopPoint
      ? [shopPoint.lat, shopPoint.lng]
      : [12.9716, 77.5946];

    const map = L.map(container, {
      center: initialCenter,
      zoom: 14,
      zoomControl: true,
      attributionControl: true,
    });

    const layerCfg = TILE_LAYERS[tileStyle];
    const tile = L.tileLayer(layerCfg.url, {
      attribution: layerCfg.attribution,
      maxZoom: 19,
    }).addTo(map);

    const group = L.layerGroup().addTo(map);

    map.on('click', (e: L.LeafletMouseEvent) => {
      if (interactivePickRef.current && onPickRef.current) {
        onPickRef.current(
          Math.round(e.latlng.lat * 10000) / 10000,
          Math.round(e.latlng.lng * 10000) / 10000
        );
      }
    });

    leafletMapRef.current = map;
    tileLayerRef.current = tile;
    overlayLayerRef.current = group;

    setTimeout(() => {
      map.invalidateSize();
    }, 100);

    return () => {
      map.remove();
      leafletMapRef.current = null;
      tileLayerRef.current = null;
      overlayLayerRef.current = null;
    };
  }, [useAppleEmbedded, appleToken]);

  // Update tile layer style
  useEffect(() => {
    const map = leafletMapRef.current;
    if (!map) return;
    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
    }
    const cfg = TILE_LAYERS[tileStyle];
    tileLayerRef.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: 19,
    }).addTo(map);
  }, [tileStyle]);

  // Update markers & routes on Leaflet
  useEffect(() => {
    const map = leafletMapRef.current;
    const group = overlayLayerRef.current;
    if (!map || !group) return;

    group.clearLayers();
    const boundsPoints: [number, number][] = [];

    if (routeCoords && routeCoords.length >= 2) {
      L.polyline(routeCoords, {
        color: '#6D28D9',
        weight: 4.5,
        opacity: 0.9,
      }).addTo(group);
    } else if (shopPoint && customerPoint) {
      const pts: [number, number][] = driverPoint
        ? [
            [shopPoint.lat, shopPoint.lng],
            [driverPoint.lat, driverPoint.lng],
            [customerPoint.lat, customerPoint.lng],
          ]
        : [
            [shopPoint.lat, shopPoint.lng],
            [customerPoint.lat, customerPoint.lng],
          ];
      L.polyline(pts, {
        color: '#6D28D9',
        weight: 3.5,
        dashArray: '6 6',
        opacity: 0.85,
      }).addTo(group);
    } else if (driverPoint && customerPoint) {
      L.polyline(
        [
          [driverPoint.lat, driverPoint.lng],
          [customerPoint.lat, customerPoint.lng],
        ],
        {
          color: '#6D28D9',
          weight: 3.5,
          dashArray: '6 6',
          opacity: 0.85,
        }
      ).addTo(group);
    }

    if (shopPoint) {
      const m = L.marker([shopPoint.lat, shopPoint.lng], {
        icon: makePinIcon('#EA580C', '#9A3412', 'Store'),
      }).addTo(group);
      m.bindPopup(`<strong>${shopPoint.label || 'Store Pickup'}</strong>`);
      boundsPoints.push([shopPoint.lat, shopPoint.lng]);
    }

    if (driverPoint) {
      const m = L.marker([driverPoint.lat, driverPoint.lng], {
        icon: makePinIcon('#6D28D9', '#4C1D95', 'Driver', trackingActive),
      }).addTo(group);
      m.bindPopup(`<strong>${driverPoint.label || 'Driver Live GPS'}</strong>`);
      boundsPoints.push([driverPoint.lat, driverPoint.lng]);
    }

    if (customerPoint) {
      const m = L.marker([customerPoint.lat, customerPoint.lng], {
        icon: makePinIcon('#15803D', '#14532D', interactivePick ? 'Pin' : 'Drop'),
        draggable: interactivePick,
      }).addTo(group);
      if (interactivePick) {
        m.on('dragend', () => {
          const pos = m.getLatLng();
          onPickRef.current?.(Math.round(pos.lat * 10000) / 10000, Math.round(pos.lng * 10000) / 10000);
        });
      }
      m.bindPopup(`<strong>${customerPoint.label || 'Delivery Location'}</strong>`);
      boundsPoints.push([customerPoint.lat, customerPoint.lng]);
    }

    if (boundsPoints.length === 1) {
      map.setView(boundsPoints[0], 15, { animate: true });
    } else if (boundsPoints.length > 1) {
      map.fitBounds(L.latLngBounds(boundsPoints), { padding: [38, 38], maxZoom: 16 });
    }
  }, [shopPoint, customerPoint, driverPoint, routeCoords, interactivePick, trackingActive]);

  // Optional embedded Apple MapKit JS when VITE_APPLE_MAPS_TOKEN is set
  useEffect(() => {
    if (!useAppleEmbedded || !appleToken || !appleContainerRef.current) return;
    let disposed = false;
    let mkMap: { destroy?: () => void } | null = null;

    loadAppleMapKitScript()
      .then(() => {
        if (disposed || !window.mapkit || !appleContainerRef.current) return;
        try {
          window.mapkit.init({
            authorizationCallback: (done) => done(appleToken),
          });
        } catch {
          // mapkit.init may already have been called once
        }
        const mk = window.mapkit;
        const centerPt = driverPoint ?? customerPoint ?? shopPoint ?? { lat: 12.9716, lng: 77.5946 };
        const map = new mk.Map(appleContainerRef.current, {
          center: new mk.Coordinate(centerPt.lat, centerPt.lng),
          showsZoomControl: true,
        });
        mkMap = map;

        const annotations: unknown[] = [];
        if (shopPoint) {
          annotations.push(
            new mk.MarkerAnnotation(new mk.Coordinate(shopPoint.lat, shopPoint.lng), {
              color: '#EA580C',
              title: shopPoint.label || 'Store',
            })
          );
        }
        if (driverPoint) {
          annotations.push(
            new mk.MarkerAnnotation(new mk.Coordinate(driverPoint.lat, driverPoint.lng), {
              color: '#6D28D9',
              title: driverPoint.label || 'Driver',
            })
          );
        }
        if (customerPoint) {
          annotations.push(
            new mk.MarkerAnnotation(new mk.Coordinate(customerPoint.lat, customerPoint.lng), {
              color: '#15803D',
              title: customerPoint.label || 'Delivery',
            })
          );
        }
        if (annotations.length > 0) {
          map.addAnnotations(annotations);
          map.showItems(annotations, { animate: true });
        }
        const linePts = (routeCoords && routeCoords.length >= 2
          ? routeCoords
          : [shopPoint, driverPoint, customerPoint].filter(Boolean).map((p) => [p!.lat, p!.lng])
        ) as [number, number][];
        if (linePts.length >= 2) {
          map.addOverlays([
            new mk.PolylineOverlay(
              linePts.map(([lat, lng]) => new mk.Coordinate(lat, lng)),
              { style: new mk.Style({ lineWidth: 4, strokeColor: '#6D28D9', strokeOpacity: 0.9 }) }
            ),
          ]);
        }
        setAppleError(null);
      })
      .catch((err) => {
        if (!disposed) {
          setAppleError(err instanceof Error ? err.message : 'Unable to load Apple MapKit JS');
          setUseAppleEmbedded(false);
        }
      });

    return () => {
      disposed = true;
      mkMap?.destroy?.();
    };
  }, [useAppleEmbedded, appleToken, shopPoint, driverPoint, customerPoint, routeCoords]);

  const displayKm = routeStats?.km ?? fallbackDistanceKm;
  const displayEta = etaMins ?? routeStats?.mins ?? null;

  return (
    <div className="rounded-2xl border border-violet-200/80 bg-white overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-[#F4F2F9] border-b border-violet-200/70 text-xs">
        <div className="flex flex-wrap items-center gap-2.5 text-zinc-700 font-medium">
          <span className="inline-flex items-center gap-1.5 text-violet-900 font-semibold">
            <MapPin className="w-3.5 h-3.5 text-violet-700" />
            {trackingActive
              ? 'Live GPS Tracking'
              : interactivePick
              ? 'Tap map or drag pin'
              : 'Live Route Map'}
          </span>
          {displayKm !== null && (
            <span className="font-mono tabular-nums text-zinc-600">{displayKm} km</span>
          )}
          {displayEta !== null && (
            <span className="font-mono tabular-nums text-violet-800 font-semibold">
              ETA {displayEta} min
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!useAppleEmbedded && (
            <div className="inline-flex items-center rounded-lg border border-violet-200 bg-white p-0.5">
              <Layers className="w-3 h-3 text-zinc-500 mx-1" />
              {(['street', 'satellite', 'dark'] as TileStyle[]).map((style) => (
                <button
                  key={style}
                  type="button"
                  onClick={() => setTileStyle(style)}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                    tileStyle === style
                      ? 'bg-violet-700 text-white'
                      : 'text-zinc-600 hover:text-zinc-900'
                  }`}
                >
                  {TILE_LAYERS[style].label}
                </button>
              ))}
            </div>
          )}

          {appleToken && (
            <button
              type="button"
              onClick={() => setUseAppleEmbedded((v) => !v)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
                useAppleEmbedded
                  ? 'bg-zinc-900 text-white border-zinc-900'
                  : 'bg-white text-zinc-700 border-violet-200 hover:bg-zinc-50'
              }`}
            >
              {useAppleEmbedded ? 'Apple Maps (On)' : 'Apple MapKit'}
            </button>
          )}

          {navDest && (
            <>
              <a
                href={buildAppleMapsUrl(navDest, navOrigin)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-white text-[11px] font-semibold whitespace-nowrap"
              >
                <Navigation className="w-3 h-3" />
                Apple Maps
                <ExternalLink className="w-2.5 h-2.5" />
              </a>
              <a
                href={buildGoogleMapsUrl(navDest, navOrigin)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-violet-300 bg-white hover:bg-violet-50 text-violet-900 text-[11px] font-semibold whitespace-nowrap"
              >
                <Navigation className="w-3 h-3" />
                Google Maps
                <ExternalLink className="w-2.5 h-2.5" />
              </a>
            </>
          )}
        </div>
      </div>

      {appleError && (
        <div className="px-3 py-1.5 bg-amber-50 border-b border-amber-200 text-[11px] text-amber-800">
          {appleError} — showing OpenStreetMap/Street view instead.
        </div>
      )}

      <div className={`relative w-full ${heightClass} bg-[#F8F6FC]`}>
        {useAppleEmbedded && appleToken ? (
          <div ref={appleContainerRef} className="w-full h-full" />
        ) : (
          <div
            ref={mapContainerRef}
            className={`w-full h-full z-0 ${interactivePick ? 'cursor-crosshair' : ''}`}
          />
        )}
      </div>
    </div>
  );
}
