import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { isLoggedIn } from './api/client.js';
import Layout from './components/Layout.jsx';
import Login from './pages/Login.jsx';

const Reports = lazy(() => import('./pages/Reports.jsx'));
const ReportEdit = lazy(() => import('./pages/ReportEdit.jsx'));
const AdvanceSettings = lazy(() => import('./pages/AdvanceSettings.jsx'));
const SyncStatus = lazy(() => import('./pages/SyncStatus.jsx'));
const RemoteTrips = lazy(() => import('./pages/RemoteTrips.jsx'));
const RemoteTripsImport = lazy(() => import('./pages/RemoteTripsImport.jsx'));
const PlanGaps = lazy(() => import('./pages/PlanGaps.jsx'));
const FillBlockedSlips = lazy(() => import('./pages/FillBlockedSlips.jsx'));
const BulkPhotoUpload = lazy(() => import('./pages/BulkPhotoUpload.jsx'));
const AdminBuilder = lazy(() => import('./pages/AdminBuilder.jsx'));

function PrivateRoute({ children }) {
  if (!isLoggedIn()) return <Navigate to="/login" replace />;
  return children;
}

function PageFallback() {
  return <p className="text-sm text-slate-400">Loading…</p>;
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route
          path="/"
          element={
            <PrivateRoute>
              <Layout />
            </PrivateRoute>
          }
        >
          <Route index element={<Navigate to="/reports" replace />} />
          <Route
            path="reports"
            element={
              <Suspense fallback={<PageFallback />}>
                <Reports />
              </Suspense>
            }
          />
          <Route
            path="reports/:slip/edit"
            element={
              <Suspense fallback={<PageFallback />}>
                <ReportEdit />
              </Suspense>
            }
          />
          <Route
            path="remote-trips"
            element={
              <Suspense fallback={<PageFallback />}>
                <RemoteTrips />
              </Suspense>
            }
          />
          <Route
            path="remote-trips/import"
            element={
              <Suspense fallback={<PageFallback />}>
                <RemoteTripsImport />
              </Suspense>
            }
          />
          <Route
            path="bulk-photos"
            element={
              <Suspense fallback={<PageFallback />}>
                <BulkPhotoUpload />
              </Suspense>
            }
          />
          <Route
            path="admin-builder"
            element={
              <Suspense fallback={<PageFallback />}>
                <AdminBuilder />
              </Suspense>
            }
          />
          <Route
            path="plan-gaps"
            element={
              <Suspense fallback={<PageFallback />}>
                <PlanGaps />
              </Suspense>
            }
          />
          <Route
            path="plan-gaps/fill"
            element={
              <Suspense fallback={<PageFallback />}>
                <FillBlockedSlips />
              </Suspense>
            }
          />
          <Route
            path="settings/advance"
            element={
              <Suspense fallback={<PageFallback />}>
                <AdvanceSettings />
              </Suspense>
            }
          />
          <Route
            path="sync"
            element={
              <Suspense fallback={<PageFallback />}>
                <SyncStatus />
              </Suspense>
            }
          />
        </Route>
        <Route path="*" element={<Navigate to="/reports" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
