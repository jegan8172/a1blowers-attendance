import 'dart:async';

import 'package:flutter/material.dart';
import 'package:google_maps_flutter/google_maps_flutter.dart';

import '../../../services/hrms_tracking_api.dart';
import '../../shared/widgets/admin_top_nav.dart';

class OverallMapPage extends StatefulWidget {
  const OverallMapPage({super.key});

  static Widget builder(BuildContext context) => const OverallMapPage();

  @override
  State<OverallMapPage> createState() => _OverallMapPageState();
}

class _OverallMapPageState extends State<OverallMapPage> {
  static const _fallback = LatLng(12.8680, 80.2190);
  static const _routeColors = <Color>[
    Color(0xFF7C3AED), Color(0xFFDC2626), Color(0xFF0891B2),
    Color(0xFF16A34A), Color(0xFFEA580C), Color(0xFFDB2777),
  ];

  GoogleMapController? _mapController;
  Timer? _timer;
  List<_OfficePin> _office = const [];
  List<_HybridRoute> _routes = const [];
  DateTime? _updatedAt;
  String? _error;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(const Duration(seconds: 30), (_) => _load());
  }

  @override
  void dispose() {
    _timer?.cancel();
    _mapController?.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final data = await HrmsTrackingApi.overallMap();
      final office = (data['office'] as List? ?? const [])
          .whereType<Map>()
          .map((row) => _OfficePin.fromJson(Map<String, dynamic>.from(row)))
          .where((pin) => pin.position != null)
          .toList();
      final routes = (data['hybridRoutes'] as List? ?? const [])
          .whereType<Map>()
          .map((row) => _HybridRoute.fromJson(Map<String, dynamic>.from(row)))
          .where((route) => route.points.isNotEmpty)
          .toList();
      if (!mounted) return;
      setState(() {
        _office = office;
        _routes = routes;
        _updatedAt = DateTime.now();
        _error = null;
        _loading = false;
      });
      _fitMap();
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = 'Overall map could not be loaded. Please retry.';
        _loading = false;
      });
    }
  }

  Future<void> _fitMap() async {
    final controller = _mapController;
    if (controller == null) return;
    final points = <LatLng>[
      ..._office.map((item) => item.position!),
      ..._routes.expand((item) => item.points),
    ];
    if (points.isEmpty) {
      await controller.animateCamera(CameraUpdate.newLatLngZoom(_fallback, 11));
      return;
    }
    if (points.length == 1) {
      await controller.animateCamera(CameraUpdate.newLatLngZoom(points.first, 14));
      return;
    }
    var south = points.first.latitude, north = points.first.latitude;
    var west = points.first.longitude, east = points.first.longitude;
    for (final point in points.skip(1)) {
      south = point.latitude < south ? point.latitude : south;
      north = point.latitude > north ? point.latitude : north;
      west = point.longitude < west ? point.longitude : west;
      east = point.longitude > east ? point.longitude : east;
    }
    if (north == south && east == west) {
      await controller.animateCamera(CameraUpdate.newLatLngZoom(points.first, 14));
      return;
    }
    await controller.animateCamera(CameraUpdate.newLatLngBounds(
      LatLngBounds(
        southwest: LatLng(south, west),
        northeast: LatLng(north, east),
      ),
      58,
    ));
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: const Color(0xFFF7F8FA),
    bottomNavigationBar: MediaQuery.sizeOf(context).width < 600
        ? const AdminMobileBottomNav(activeRoute: '/admin/overall-map')
        : null,
    body: Column(
      children: [
        if (MediaQuery.sizeOf(context).width >= 600)
          const AdminTopNav(activeRoute: '/admin/overall-map'),
        Expanded(
          child: Stack(
            children: [
              GoogleMap(
                initialCameraPosition: const CameraPosition(target: _fallback, zoom: 11),
                onMapCreated: (controller) {
                  _mapController = controller;
                  _fitMap();
                },
                markers: _markers,
                polylines: _polylines,
                myLocationButtonEnabled: false,
                mapToolbarEnabled: false,
              ),
              Positioned(
                top: 18, left: 18, right: 18,
                child: _MapLegend(
                  officeCount: _office.length,
                  routeCount: _routes.length,
                  updatedAt: _updatedAt,
                  loading: _loading,
                  onRefresh: _loading ? null : _load,
                ),
              ),
              if (!_loading && _office.isEmpty && _routes.isEmpty)
                const Center(child: _EmptyMap()),
              if (_error != null)
                Positioned(
                  left: 18, right: 18, bottom: 22,
                  child: Material(
                    color: Colors.transparent,
                    child: Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(color: const Color(0xFFFFE9E7), borderRadius: BorderRadius.circular(10)),
                      child: Row(children: [
                        const Icon(Icons.error_outline, color: Color(0xFFB42318)),
                        const SizedBox(width: 8), Expanded(child: Text(_error!)),
                      ]),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ],
    ),
  );

  Set<Marker> get _markers => {
    for (final pin in _office)
      Marker(
        markerId: MarkerId('office-${pin.employeeUserId}'), position: pin.position!,
        icon: BitmapDescriptor.defaultMarkerWithHue(BitmapDescriptor.hueAzure),
        infoWindow: InfoWindow(title: pin.name, snippet: 'Office employee • ${pin.address ?? 'Latest GPS location'}'),
      ),
    for (var index = 0; index < _routes.length; index++)
      if (_routes[index].points.isNotEmpty)
        Marker(
          markerId: MarkerId('hybrid-${_routes[index].employeeUserId}'), position: _routes[index].points.last,
          icon: BitmapDescriptor.defaultMarkerWithHue(BitmapDescriptor.hueViolet),
          infoWindow: InfoWindow(title: _routes[index].name, snippet: 'Hybrid employee • Latest route location'),
        ),
  };

  Set<Polyline> get _polylines => {
    for (var index = 0; index < _routes.length; index++)
      Polyline(
        polylineId: PolylineId('hybrid-route-${_routes[index].employeeUserId}'),
        points: _routes[index].points,
        color: _routeColors[index % _routeColors.length],
        width: 5,
      ),
  };
}

class _MapLegend extends StatelessWidget {
  const _MapLegend({required this.officeCount, required this.routeCount, required this.updatedAt, required this.loading, required this.onRefresh});
  final int officeCount;
  final int routeCount;
  final DateTime? updatedAt;
  final bool loading;
  final VoidCallback? onRefresh;

  @override
  Widget build(BuildContext context) => Card(
    elevation: 4,
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      child: Row(children: [
        const Icon(Icons.map_outlined, color: Color(0xFF081B3C)),
        const SizedBox(width: 8),
        const Text('Overall Map', style: TextStyle(fontWeight: FontWeight.w800)),
        const SizedBox(width: 18),
        _legendDot(const Color(0xFF039BE5), '$officeCount Office'),
        const SizedBox(width: 12),
        _legendDot(const Color(0xFF7C3AED), '$routeCount Hybrid routes'),
        const Spacer(),
        if (updatedAt != null) Text('Updated ${updatedAt!.hour.toString().padLeft(2, '0')}:${updatedAt!.minute.toString().padLeft(2, '0')}', style: const TextStyle(fontSize: 12, color: Color(0xFF657087))),
        IconButton(tooltip: 'Refresh map', onPressed: onRefresh, icon: loading ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.refresh_rounded)),
      ]),
    ),
  );

  Widget _legendDot(Color color, String text) => Row(mainAxisSize: MainAxisSize.min, children: [
    Container(width: 9, height: 9, decoration: BoxDecoration(color: color, shape: BoxShape.circle)),
    const SizedBox(width: 5), Text(text, style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600)),
  ]);
}

class _EmptyMap extends StatelessWidget {
  const _EmptyMap();
  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: const EdgeInsets.all(22),
      child: Column(mainAxisSize: MainAxisSize.min, children: const [
        Icon(Icons.location_off_outlined, size: 34, color: Color(0xFF657087)),
        SizedBox(height: 8),
        Text('No locations available today', style: TextStyle(fontWeight: FontWeight.w700)),
        SizedBox(height: 4),
        Text('Locations appear after employees check in and share GPS data.', textAlign: TextAlign.center),
      ]),
    ),
  );
}

class _OfficePin {
  const _OfficePin({required this.employeeUserId, required this.name, required this.position, this.address});
  final int employeeUserId;
  final String name;
  final LatLng? position;
  final String? address;
  factory _OfficePin.fromJson(Map<String, dynamic> json) => _OfficePin(
    employeeUserId: int.tryParse('${json['employeeUserId']}') ?? 0,
    name: json['name']?.toString() ?? 'Employee',
    position: _position(json), address: json['address']?.toString(),
  );
}

class _HybridRoute {
  const _HybridRoute({required this.employeeUserId, required this.name, required this.points});
  final int employeeUserId;
  final String name;
  final List<LatLng> points;
  factory _HybridRoute.fromJson(Map<String, dynamic> json) => _HybridRoute(
    employeeUserId: int.tryParse('${json['employeeUserId']}') ?? 0,
    name: json['name']?.toString() ?? 'Employee',
    points: (json['points'] as List? ?? const []).whereType<Map>().map((row) => _position(Map<String, dynamic>.from(row))).whereType<LatLng>().toList(),
  );
}

LatLng? _position(Map<String, dynamic> json) {
  final latitude = double.tryParse('${json['latitude']}');
  final longitude = double.tryParse('${json['longitude']}');
  if (latitude == null || longitude == null) return null;
  return LatLng(latitude, longitude);
}
